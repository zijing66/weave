import { closeSync, openSync, readSync, statSync, type BigIntStats } from 'node:fs';
import { open as openAsync, stat as statAsync } from 'node:fs/promises';
import {
  bareModelName,
  effortLevelOf,
  permissionModeOf,
  switchedModelOf,
  type ActivityFactsCache,
  type EffortFact,
  type ModelSwitchFact,
} from '@weavecode/harness';
import { HARNESS_SESSION_CONTROL, isHarness } from '@weavecode/core';
import { transcriptProbeFor } from '../surfaces.js';

/**
 * 会话转录探测（「已中断」判据的服务端半边）。
 *
 * hook 域**没有**中断事件——用户按 ESC 打断后，实测 45 次里 41 次连 Stop 都不发，
 * 事件流直接静默，会话于是永远停在「生成中」。真相只在转录里（解析归 harness 的
 * `interruptMarkerAt`），故把 hook 事件旁路带来的转录路径**留在内存**（与 paneEnv /
 * inbox 凭据同口径：不落库、daemon 重启即清零，靠下一次 hook 事件补回），按需读尾部。
 * 模型与模式同理只在**最后活动时**照会（`currentModelAt` / `currentModeAt`），故都是
 * 「最后已知」：路径与换模型闩重启即清零，前者靠下一次事件里旁路带回来（见
 * {@link dbTranscriptPathResolver}），后者回读库里那条落定事件（见
 * {@link dbModelFactResolver}）——否则「换完就放着」的会话会一直显示切换前的模型。
 */

/** 尾读字节数：中断标记落在这一轮末尾（其后最多几条收尾/附属记录），64KB 足够。 */
const TAIL_BYTES = 64 * 1024;
const PROBE_CACHE_NS = 'session-probe-v2';

/** 没有可答的事实（未登记路径）。 */
const NO_FACTS = { model: null, mode: null, effort: null, contextTokens: null, contextWindow: null } as const;

function probeSigOf(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.size}:${st.mtimeNs}`;
}

/** 读文件尾部（读不到 → null，不猜）。 */
export function readTail(path: string, bytes = TAIL_BYTES): string | null {
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      const n = readSync(fd, buf, 0, buf.length, start);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 异步尾读（启动预热用：不阻塞事件循环，避免拖慢同拍的启动装配）。 */
async function readTailAsync(
  path: string,
  bytes = TAIL_BYTES,
): Promise<{ sig: string; size: number; tail: string | null } | null> {
  let st: BigIntStats;
  try {
    st = await statAsync(path, { bigint: true });
  } catch {
    return null;
  }
  const size = Number(st.size);
  const sig = probeSigOf(st);
  try {
    const start = Math.max(0, size - bytes);
    const fh = await openAsync(path, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      const read = await fh.read(buf, 0, buf.length, start);
      return { sig, size, tail: buf.subarray(0, read.bytesRead).toString('utf8') };
    } finally {
      await fh.close();
    }
  } catch {
    return { sig, size, tail: null };
  }
}

/**
 * 装配用兜底：路径从库里该会话最近一条事件的旁路字段补回（与入站侧读同一个
 * `transcriptPath`）。每个会话在 daemon 生命周期里最多查一次——查到即写回内存。
 */
export function dbTranscriptPathResolver(events: {
  listBySession(sessionId: string, limit?: number): Array<{ payload: string }>;
}): (sessionId: string) => string | null {
  return (sessionId) => {
    // 最新一条往往不带路径（claude 的 Stop / agy 的收尾行都没有）——向前扫一个小
    // 窗口取最近带路径的那条（agy 只有 SessionStart 带）。窗口内全无 = null。
    // listBySession 升序回行（最新在尾），从尾往头翻。
    const rows = events.listBySession(sessionId, 20);
    for (let i = rows.length - 1; i >= 0; i--) {
      try {
        const raw = JSON.parse(rows[i]!.payload) as {
          transcriptPath?: unknown;
          raw?: { transcript_path?: unknown };
        };
        if (typeof raw.transcriptPath === 'string' && raw.transcriptPath) return raw.transcriptPath;
        // 存量行兜底：旧归一器只把路径装进 raw.transcript_path（agy 2026-12-07 前的
        // 全部事件）——顶层没有时翻一翻，新行都有顶层键、这一步通常不命中。
        const fromRaw = raw.raw?.transcript_path;
        if (typeof fromRaw === 'string' && fromRaw) return fromRaw;
      } catch {
        // 坏行跳过，继续往前翻
      }
    }
    return null;
  };
}

/**
 * 装配用兜底：换模型那把闩只在内存，daemon 一重启就没了，而转录**只**在 assistant
 * 消息上照会模型——换完没再跑一轮的会话（「切了就放着」最常见）会一直显示切换前
 * 那个模型。于是回读库里这条会话最近一条「模型落定」事件（换模型 / 重开会话）：
 * 是换模型就答得出新值，是重开则什么都不补（宿主把模型交还重定了，不猜）。
 * 每个会话在 daemon 生命周期里最多查一次（见 `SessionProbe.switchOf`）。
 */
export function dbModelFactResolver(
  events: {
    listBySession(
      sessionId: string,
      limit?: number,
      beforeId?: number,
      types?: readonly string[],
    ): Array<{ eventType: string; payload: string }>;
    latestBySessionTypes?(
      sessionId: string,
      types: readonly string[],
    ): { eventType: string; payload: string } | null;
  },
  harnessOf: (sessionId: string) => string | null,
): (sessionId: string) => ModelSwitchFact | null {
  return (sessionId) => {
    const harness = harnessOf(sessionId);
    const types = harness && isHarness(harness) ? HARNESS_SESSION_CONTROL[harness].modelFactEvents : [];
    if (types.length === 0) return null;
    const latest = events.latestBySessionTypes
      ? events.latestBySessionTypes(sessionId, types)
      : events.listBySession(sessionId, 1, undefined, types).at(-1);
    if (!latest) return null;
    try {
      const raw = (JSON.parse(latest.payload) as { raw?: unknown }).raw;
      return switchedModelOf(latest.eventType, raw);
    } catch {
      return null;
    }
  };
}

/**
 * 装配用兜底：推理档位 / 执行模式的事件账同样只在内存，daemon 重启即清零。回读库里
 * 该会话最近一条带 `effort.level` / `permission_mode` 的事件（ingest 侧本来就从事件
 * payload 提取，见 inbox-worker 的 noteEffort/noteMode——同一键形同一来源）。
 * 每个会话在 daemon 生命周期里最多查一次（`probedEffort` / `probedMode`）。
 */
export function dbEffortResolver(events: {
  listBySession(
    sessionId: string,
    limit?: number,
  ): Array<{ payload: string; source?: string }>;
}): (sessionId: string) => { level: string; at: string | null } | null {
  return (sessionId) => {
    const rows = events.listBySession(sessionId, 1);
    const latest = rows[rows.length - 1];
    if (!latest) return null;
    try {
      const raw = (JSON.parse(latest.payload) as { raw?: unknown }).raw;
      // 存量事件没有 effort 键时，档位事实从模型 slug 尾段析出（归 harness 的
      // 转录探测面；harness 取行自带 source——getBySessionId 不填 harness 计算字段）
      const level =
        effortLevelOf(raw) ??
        (isHarness(latest.source)
          ? transcriptProbeFor(latest.source)?.effortFromModelName?.(
              (raw as { model?: unknown } | null)?.model,
            ) ?? null
          : null);
      if (!level) return null;
      const ts = (raw as { timestamp?: unknown } | null)?.timestamp;
      return { level, at: typeof ts === 'string' && ts ? ts : null };
    } catch {
      return null;
    }
  };
}

export function dbModeResolver(events: {
  listBySession(sessionId: string, limit?: number): Array<{ payload: string }>;
}): (sessionId: string) => string | null {
  return (sessionId) => {
    const rows = events.listBySession(sessionId, 1);
    const latest = rows[rows.length - 1];
    if (!latest) return null;
    try {
      return permissionModeOf((JSON.parse(latest.payload) as { raw?: unknown }).raw);
    } catch {
      return null;
    }
  };
}

/**
 * 档位 + 模式合并回读：两者都取「该会话最近一条事件」，拆成两次 resolver 就是
 * 同一行查两遍。结果按会话 memo（库里那条事件不会变，每个会话问一次就够）。
 */
export function dbEffortModeResolver(events: {
  listBySession(
    sessionId: string,
    limit?: number,
  ): Array<{ payload: string; source?: string }>;
}): (sessionId: string) => {
  effort: { level: string; at: string | null } | null;
  mode: string | null;
} {
  const cache = new Map<string, { effort: { level: string; at: string | null } | null; mode: string | null }>();
  return (sessionId) => {
    const hit = cache.get(sessionId);
    if (hit) return hit;
    let result: { effort: { level: string; at: string | null } | null; mode: string | null } = {
      effort: null,
      mode: null,
    };
    const rows = events.listBySession(sessionId, 1);
    const latest = rows[rows.length - 1];
    if (latest) {
      try {
        const raw = (JSON.parse(latest.payload) as { raw?: unknown }).raw;
        const level =
          effortLevelOf(raw) ??
          (isHarness(latest.source)
            ? transcriptProbeFor(latest.source)?.effortFromModelName?.(
                (raw as { model?: unknown } | null)?.model,
              ) ?? null
            : null);
        const ts = (raw as { timestamp?: unknown } | null)?.timestamp;
        result = {
          effort: level ? { level, at: typeof ts === 'string' && ts ? ts : null } : null,
          mode: permissionModeOf(raw),
        };
      } catch {
        // 坏行 = 没有事实
      }
    }
    cache.set(sessionId, result);
    return result;
  };
}
function emptyFacts(size: number): TailFacts {
  return {
    size,
    markerAt: null,
    markerEndsTail: false,
    model: null,
    mode: null,
    effort: null,
    contextTokens: null,
    contextWindow: null,
    lastAssistant: null,
  };
}

interface TailFacts {
  size: number;
  markerAt: number | null;
  /** 最后一条标记就是转录最后一条对话条目（其后无模型输出、无新的用户输入）。 */
  markerEndsTail: boolean;
  model: string | null;
  mode: string | null;
  effort: EffortFact | null;
  contextTokens: number | null;
  contextWindow: number | null;
  lastAssistant: { at: string; outputTokens: number } | null;
}

export class SessionProbe {
  constructor(
    /**
     * 路径的内存副本没了以后的兜底（daemon 重启后第一拍）：不补的话，重启后**没有
     * 新事件**的会话（已收尾 / 闲置中的那些）模型与模式会一直显示「未知」。
     */
    private readonly fallbackPath?: (sessionId: string) => string | null,
    /** 重启后补换模型闩（见 {@link dbModelFactResolver}）。 */
    private readonly fallbackSwitch?: (sessionId: string) => ModelSwitchFact | null,
    /** 重启后补推理档位 / 执行模式（见 {@link dbEffortResolver}/{@link dbModeResolver}）。 */
    private readonly fallbackEffort?: (sessionId: string) => { level: string; at: string | null } | null,
    private readonly fallbackMode?: (sessionId: string) => string | null,
    /** 会话归属 harness（转录文法按面取，不写 harness 名分支）。 */
    private readonly harnessOf?: (sessionId: string) => string | null,
    /** 文件面事实的持久缓存（按文件身份+大小+mtime 命中，重启免重读尾窗）。 */
    private readonly cache?: ActivityFactsCache,
  ) {}

  /** sessionId → 转录路径（内存态；hook 事件每次上报都覆盖刷新）。 */
  private readonly paths = new Map<string, string>();
  /** 路径 → 上次读到的事实（按文件签名缓存：文件没变就不重读）。 */
  private readonly marks = new Map<string, { sig: string; facts: TailFacts }>();
  /** sessionId → 最后已知的模型/模式/上下文占用（读到就记；见 `latched`）。 */
  private readonly known = new Map<
    string,
    {
      model: string | null;
      mode: string | null;
      effort: EffortFact | null;
      contextTokens: number | null;
      contextWindow: number | null;
    }
  >();
  /**
   * sessionId → 宿主落定的换模型（`PostModelSwitch`）+ 记下的那一刻转录里还是哪个
   * 模型。转录只在 assistant 消息上照会模型，切完不跑一轮就永远读不到新值——故
   * 换模型这件事得由事件先说，等转录自己跟上（照会的值不再是 `stale`）才交还给它。
   */
  private readonly switched = new Map<string, { stale: string | null; model: string }>();
  /** sessionId → 已经向库要过换模型闩了（库里那条事件不会变，问一次就够）。 */
  private readonly probed = new Set<string>();
  /** sessionId → 推理档位事件事实（每次带 `effort` 的事件覆盖，带事件时刻）：
   *  与转录路的事实按时刻比新旧（见 `currentEffort`——`/effort` 切换那拍只有
   *  转录 stdout，别让上一轮的旧事件值压过它）。 */
  private readonly efforts = new Map<string, { level: string; at: string | null }>();
  /** sessionId → 事件自带的执行模式（每条事件覆盖）：比转录早一步，见 `noteMode`。 */
  private readonly modes = new Map<string, string>();
  /** 档位/模式的库里补账已问过（事件账不会变，问一次就够）。 */
  private readonly probedEffort = new Set<string>();
  private readonly probedMode = new Set<string>();
  /** sessionId → 归属 harness（查到即缓存，避免每次重读转录都回库查）。 */
  private readonly harnesses = new Map<string, string>();

  noteTranscript(sessionId: string, path: string | null): void {
    if (path) this.paths.set(sessionId, path);
  }

  private pathOf(sessionId: string): string | null {
    const known = this.paths.get(sessionId);
    if (known) return known;
    const fromDb = this.fallbackPath?.(sessionId) ?? null;
    if (fromDb) this.paths.set(sessionId, fromDb);
    return fromDb;
  }

  /**
   * 该会话的转录路径（没登记过 → null）：按需读**全量**转录的地方用（改动汇总要
   * 从头扫 tool_use，尾窗读不到），路径归一处，别处不自己拼 projects 目录。
   */
  transcriptPathOf(sessionId: string): string | null {
    return this.pathOf(sessionId);
  }

  /** 已知转录路径全集（去重；全局搜索的 rg 文件清单源——路径都是 hook 旁路上报的，非用户输入）。 */
  knownTranscriptPaths(): string[] {
    return [...new Set(this.paths.values())];
  }

  /** 转录路径 → sessionId 反查账（全局搜索命中定位用；同路径多会话取先登记者）。 */
  knownTranscripts(): ReadonlyMap<string, string> {
    return this.paths;
  }

  forget(sessionId: string): void {
    const path = this.paths.get(sessionId);
    if (path) {
      this.marks.delete(path);
      this.cache?.delete?.(`${PROBE_CACHE_NS}:${path}`);
    }
    this.paths.delete(sessionId);
    this.known.delete(sessionId);
    this.switched.delete(sessionId);
    this.probed.delete(sessionId);
    this.efforts.delete(sessionId);
    this.modes.delete(sessionId);
    this.probedEffort.delete(sessionId);
    this.probedMode.delete(sessionId);
    this.harnesses.delete(sessionId);
  }

  /** 推理档位（`effort.level`，事件自带，带事件时刻）：逐条覆盖，与模型/模式同口径只放内存。 */
  noteEffort(sessionId: string, level: string, at: string | null = null): void {
    this.efforts.set(sessionId, { level, at });
  }

  /** 最后已知的推理档位：事件与转录**两路事实按时刻比新旧**，没有的缺哪路用哪路。
   *  时刻缺了答不了新旧（api-request-blob 复述行之类），按旧口径事件优先——转录
   *  路的兜底本就是为了 daemon 重启那一拍（事件只有工具/回合类才带 effort，
   *  重启后若一直只有通知类事件，没这层就会长期显「未知」）。
   *  时刻比较真正的意义：`/effort` 切换那拍只有转录 stdout 事实，事件还是上一轮
   *  的旧档位——不比时刻，切换要等下一轮才显示得出。 */
  currentEffort(sessionId: string): string | null {
    return this.effortOf(sessionId, this.latched(sessionId).effort);
  }

  private effortOf(sessionId: string, fact: EffortFact | null): string | null {
    if (!this.efforts.has(sessionId) && !this.probedEffort.has(sessionId)) {
      this.probedEffort.add(sessionId);
      const fromDb = this.fallbackEffort?.(sessionId);
      if (fromDb) this.efforts.set(sessionId, fromDb);
    }
    const event = this.efforts.get(sessionId);
    if (!event) return fact?.level ?? null;
    if (!fact) return event.level;
    if (fact.at === null) return event.level;
    if (event.at === null) return fact.level;
    return Date.parse(fact.at) >= Date.parse(event.at) ? fact.level : event.level;
  }

  /**
   * 上下文窗口占用（token 数）：转录最后一条 assistant 的 usage 四项之和，语义是
   * 「上一轮完成时」——与模型/模式同为「最后已知」。没有转录 / 还没跑过一轮 →
   * null（不猜）。
   */
  currentContextTokens(sessionId: string): number | null {
    return this.latched(sessionId).contextTokens;
  }

  /** 最后一条 assistant 输出（时刻 + output tokens）：effort 确认框的缓存热窗判据。 */
  lastAssistantOutput(sessionId: string): { at: string; outputTokens: number } | null {
    const path = this.pathOf(sessionId);
    return path ? this.factsOf(sessionId).lastAssistant : null;
  }

  /** 宿主落定的换模型（`PostModelSwitch` 的 `to_model`）：立刻生效，见 `switched`。 */
  noteModel(sessionId: string, model: string): void {
    const path = this.pathOf(sessionId);
    this.switched.set(sessionId, { stale: path ? this.factsOf(sessionId).model : null, model });
  }

  /**
   * 宿主开 / 恢复会话（`SessionStart`）：模型由宿主重新决定，此前的「最后已知」与
   * 换模型闩一律作废、下一次问重新读——`--resume` 起来会落回默认模型，而转录里还
   * 只有上一轮的照会，旧答案既可能不是此刻的模型、也会让 `switched` 的 stale 对照
   * 永远对不上（新照会恰好等于 stale 时标签就再也改不回来）。带了值就以它为准
   * （claude 的 resume 也带：全局配置里的默认模型，见 harness 的 `startedModelOf`）。
   */
  sessionStarted(sessionId: string, model: string | null): void {
    this.known.delete(sessionId);
    this.switched.delete(sessionId);
    this.probed.delete(sessionId);
    if (model) this.noteModel(sessionId, model);
  }

  /**
   * 转录还在不在：true/false；路径都不知道 → null（不猜）。
   *
   * 会话行是采集出来的、与转录那份文件同生不同死——转录被清理/删掉后列表照旧
   * 有行，`claude --resume <id>` 却在 pane 里当场报 "No conversation found"。
   * 故「打开」前与列表渲染前都得先问这一句。空文件也算没有（没有可接的对话）。
   */
  transcriptPresent(sessionId: string): boolean | null {
    const path = this.pathOf(sessionId);
    if (!path) return null;
    try {
      return statSync(path).size > 0;
    } catch {
      return false;
    }
  }

  /**
   * 单会话的中断时刻（ms）：转录最后一条中断标记**晚于**最后一条主回合事件才算
   * ——之后任何主回合事件（用户又发了一条、工具收尾）都会把它盖过去，故是自愈的；
   * 标记就是转录最后一条对话条目时直接算（其后的事件不属于新回合：切模型、被打断
   * 工具的收尾、后台子代理——按事件时刻比会把这个终态读成「回合还开着」）。
   * 未知路径/读不到/没标记一律 null（不猜）。基准由调用方给（`lastMainEventAtOf`
   * ，排除 SubagentStop——后台子代理收尾与主回合无关，中断后异步到达不该盖掉它）。
   */
  interruptedAt(sessionId: string, lastMainEventAt: string): number | null {
    const path = this.pathOf(sessionId);
    if (!path) return null;
    return this.interruptedFrom(this.factsOf(sessionId), lastMainEventAt);
  }

  private interruptedFrom(facts: TailFacts, lastMainEventAt: string): number | null {
    const marker = facts.markerAt;
    if (marker === null) return null;
    if (facts.markerEndsTail) return marker;
    const seen = Date.parse(lastMainEventAt);
    return Number.isFinite(seen) && marker > seen ? marker : null;
  }

  /**
   * 列表行一次取齐的探测快照：尾读/闩/事件账各只走一遍，省掉逐字段重复 stat。
   * `lastMainEventAt` 缺省 = 不算中断态（调用方只在 turnOpen 时传）。
   */
  snapshotOf(
    sessionId: string,
    lastMainEventAt?: string,
  ): {
    model: string | null;
    mode: string | null;
    effort: string | null;
    contextTokens: number | null;
    contextWindow: number | null;
    transcriptPresent: boolean | null;
    interruptedAt: number | null;
  } {
    const path = this.pathOf(sessionId);
    const facts = path ? this.factsOf(sessionId) : null;
    const latched = this.latchedFrom(sessionId, facts);
    return {
      model: latched.model,
      mode: this.modeOf(sessionId, latched.mode),
      effort: this.effortOf(sessionId, latched.effort),
      contextTokens: latched.contextTokens,
      contextWindow: latched.contextWindow,
      transcriptPresent: path ? (facts ? facts.size > 0 : false) : null,
      interruptedAt:
        facts && lastMainEventAt !== undefined ? this.interruptedFrom(facts, lastMainEventAt) : null,
    };
  }

  /** 轻量探测（列表默认口径）：只 stat 判转录在不在，中断态仅 turnOpen 时才读尾；
   *  模型/模式/上下文等重字段按需走完整 snapshotOf。 */
  lightSnapshotOf(
    sessionId: string,
    lastMainEventAt?: string,
  ): {
    model: null;
    mode: null;
    effort: null;
    contextTokens: null;
    contextWindow: null;
    transcriptPresent: boolean | null;
    interruptedAt: number | null;
  } {
    const path = this.pathOf(sessionId);
    let transcriptPresent: boolean | null = null;
    if (path) {
      try {
        transcriptPresent = statSync(path).size > 0;
      } catch {
        transcriptPresent = false;
      }
    }
    const interruptedAt =
      path && lastMainEventAt !== undefined
        ? this.interruptedFrom(this.factsOf(sessionId), lastMainEventAt)
        : null;
    return {
      model: null,
      mode: null,
      effort: null,
      contextTokens: null,
      contextWindow: null,
      transcriptPresent,
      interruptedAt,
    };
  }

  /** 最近一轮真跑过的模型（转录 `message.model`）；未知/读不到一律 null（不猜）。 */
  currentModel(sessionId: string): string | null {
    return this.latched(sessionId).model;
  }

  /** light 列表用的模型读数：只读 warm / 上次快照留下的缓存事实，不读盘不查库。 */
  peekModel(sessionId: string): string | null {
    const path = this.paths.get(sessionId);
    const fromTranscript = (path ? this.marks.get(path)?.facts.model : null) ?? null;
    const switched = this.switched.get(sessionId);
    if (switched && fromTranscript === switched.stale) return switched.model;
    return fromTranscript ?? this.known.get(sessionId)?.model ?? null;
  }

  /**
   * 事件自带的执行模式（`raw.permission_mode`）：每条事件都带、答的是「此刻」，故压过
   * 转录——宿主切模式（Shift+Tab）既不落转录也没有专门事件，转录那条只能追到上一次
   * 写条目的那一刻。没有事件（daemon 重启后的第一拍）才回落转录。
   */
  noteMode(sessionId: string, mode: string): void {
    this.modes.set(sessionId, mode);
  }

  /** 最后一次活动时的执行模式：事件优先、转录兜底；两者都没有即 null（不猜）。 */
  currentMode(sessionId: string): string | null {
    return this.modeOf(sessionId, this.latched(sessionId).mode);
  }

  private modeOf(sessionId: string, factMode: string | null): string | null {
    if (!this.modes.has(sessionId) && !this.probedMode.has(sessionId)) {
      this.probedMode.add(sessionId);
      const fromDb = this.fallbackMode?.(sessionId);
      if (fromDb) this.modes.set(sessionId, fromDb);
    }
    const eventMode = this.modes.get(sessionId) ?? null;
    const harness = this.harnessFor(sessionId);
    const probe = harness && isHarness(harness) ? transcriptProbeFor(harness) : null;
    if (probe?.resolveMode) return probe.resolveMode(eventMode, factMode);
    return eventMode ?? factMode;
  }

  /**
   * 模型/模式在 UI 上承诺的是**最后已知**，不是「此刻尾窗里有没有」：尾窗只有 64KB，
   * 一轮的尾巴若被一条大记录占满、或刚压缩完还没有 assistant 条目，这一拍就什么
   * 都读不到。更要命的是读空的那一拍会按文件大小被缓存住——会话一完成文件不再
   * 增长，那口 null 就钉死了，界面上直接掉回「未知」。故读到就记住，读空沿用：
   * 值只会被**更新的值**替换，不会被读空擦掉。中断标记不参与闩（它按「晚于最后
   * 一条事件」判，陈旧标记必须能被新事件盖过）。
   */
  private latched(sessionId: string): {
    model: string | null;
    mode: string | null;
    effort: EffortFact | null;
    contextTokens: number | null;
    contextWindow: number | null;
  } {
    const path = this.pathOf(sessionId);
    return this.latchedFrom(sessionId, path ? this.factsOf(sessionId) : null);
  }

  private latchedFrom(
    sessionId: string,
    facts: TailFacts | null,
  ): {
    model: string | null;
    mode: string | null;
    effort: EffortFact | null;
    contextTokens: number | null;
    contextWindow: number | null;
  } {
    const f = facts ?? NO_FACTS;
    const prev = this.known.get(sessionId);
    const next = {
      model: this.switchedModel(sessionId, f.model) ?? prev?.model ?? null,
      mode: f.mode ?? prev?.mode ?? null,
      effort: f.effort ?? prev?.effort ?? null,
      // 上下文占用跟着转录走（每轮 assistant 记录刷新）：读到新值即替换，读空沿用。
      contextTokens: f.contextTokens ?? prev?.contextTokens ?? null,
      contextWindow: f.contextWindow ?? prev?.contextWindow ?? null,
    };
    if (
      !prev ||
      prev.model !== next.model ||
      prev.mode !== next.mode ||
      prev.effort !== next.effort ||
      prev.contextTokens !== next.contextTokens ||
      prev.contextWindow !== next.contextWindow
    ) {
      this.known.set(sessionId, next);
    }
    return next;
  }

  /** 启动后台预热：有界并发读转录尾部，分块让出事件循环，把列表会用到的转录事实先读进缓存。 */
  async warm(sessionIds: readonly string[], chunkSize = 20): Promise<void> {
    let next = 0;
    let done = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= sessionIds.length) return;
        const id = sessionIds[index]!;
        const path = this.pathOf(id);
        if (path) await this.warmOne(id, path);
        done++;
        if (done % chunkSize === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const concurrency = Math.min(4, sessionIds.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  private async warmOne(sessionId: string, path: string): Promise<void> {
    let sig: string | null = null;
    try {
      sig = probeSigOf(await statAsync(path, { bigint: true }));
    } catch {
      return;
    }
    const mem = this.marks.get(path);
    if (mem?.sig === sig) return;
    if (this.cachedFacts(path, sig)) return;
    const read = await readTailAsync(path);
    if (!read) return;
    if (read.tail === null) return;
    const facts = this.factsFromTail(sessionId, read.size, read.tail);
    this.rememberFacts(path, read.sig, facts);
  }

  private rememberFacts(path: string, sig: string, facts: TailFacts): void {
    this.marks.set(path, { sig, facts });
    this.cache?.set(`${PROBE_CACHE_NS}:${path}`, { sig, facts });
  }

  private cachedFacts(path: string, sig: string): TailFacts | null {
    const raw = this.cache?.get(`${PROBE_CACHE_NS}:${path}`) as { sig?: unknown; facts?: unknown } | undefined;
    if (!raw || raw.sig !== sig || !raw.facts || typeof raw.facts !== 'object') return null;
    const facts = raw.facts as TailFacts;
    if (typeof facts.size !== 'number') return null;
    this.marks.set(path, { sig, facts });
    return facts;
  }

  /**
   * 换模型事件压过转录：只要转录照会的还是切换前那个模型（切完还没真跑一轮），
   * 就答事件说的新值；转录自己跟上（照会别的值）即交还给它。
   */
  private switchedModel(sessionId: string, fromTranscript: string | null): string | null {
    const switched = this.switchOf(sessionId, fromTranscript);
    return switched && fromTranscript === switched.stale ? switched.model : fromTranscript;
  }

  /**
   * 换模型闩：内存里有就用内存的；没有（daemon 刚重启）就向库要一次——拿事件的
   * `from_model` 与转录此刻照会的值比（剥网关前缀，`custom_openai/ftm` 对 `ftm`），
   * 相同即宿主还没跑过新一轮，闩才成立；不同则事件早于转录，交还转录。
   */
  private switchOf(
    sessionId: string,
    fromTranscript: string | null,
  ): { stale: string | null; model: string } | undefined {
    const hit = this.switched.get(sessionId);
    if (hit || !fromTranscript || this.probed.has(sessionId)) return hit;
    this.probed.add(sessionId);
    const fact = this.fallbackSwitch?.(sessionId);
    if (!fact || fact.from === null || bareModelName(fact.from) !== bareModelName(fromTranscript)) {
      return undefined;
    }
    const switched = { stale: fromTranscript, model: fact.to };
    this.switched.set(sessionId, switched);
    return switched;
  }

  private harnessFor(sessionId: string): string | null {
    const cached = this.harnesses.get(sessionId);
    if (cached) return cached;
    const harness = this.harnessOf?.(sessionId) ?? null;
    if (harness) this.harnesses.set(sessionId, harness);
    return harness;
  }

  private factsOf(sessionId: string): TailFacts {
    const path = this.pathOf(sessionId);
    if (!path) return emptyFacts(-1);
    let st: BigIntStats;
    try {
      st = statSync(path, { bigint: true });
    } catch {
      return emptyFacts(-1);
    }
    const sig = probeSigOf(st);
    const hit = this.marks.get(path);
    if (hit?.sig === sig) return hit.facts;
    const cached = this.cachedFacts(path, sig);
    if (cached) return cached;
    const tail = readTail(path);
    const facts = this.factsFromTail(sessionId, Number(st.size), tail);
    if (tail !== null) this.rememberFacts(path, sig, facts);
    return facts;
  }

  private factsFromTail(sessionId: string, size: number, tail: string | null): TailFacts {
    const harness = this.harnessFor(sessionId);
    const probe = harness && isHarness(harness) ? transcriptProbeFor(harness) : null;
    return {
      size,
      markerAt: tail === null ? null : probe?.interruptMarkerAt?.(tail) ?? null,
      markerEndsTail: tail !== null && (probe?.interruptMarkerEndsTail?.(tail) ?? false),
      model: tail === null ? null : probe?.modelAt?.(tail) ?? null,
      mode: tail === null ? null : probe?.modeAt?.(tail) ?? null,
      effort: tail === null ? null : probe?.effortAt?.(tail) ?? null,
      contextTokens: tail === null ? null : probe?.contextTokensAt?.(tail) ?? null,
      contextWindow: tail === null ? null : probe?.contextWindowAt?.(tail) ?? null,
      lastAssistant: tail === null ? null : probe?.lastAssistantOutputAt?.(tail) ?? null,
    };
  }
}
