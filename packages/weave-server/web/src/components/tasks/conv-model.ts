import type { HarnessLifecycle } from '@weavecode/core/harness';
import type {
  CommandExecutionRow,
  HookEventRow,
  SessionMessageRow,
  SessionPlan,
  SessionWidgets,
  UploadFile,
} from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import { promptOf, rawOf, stripPromptDecor, taskNotificationOf, turnSummaryOf } from '@/lib/hook-payload';
import { isCompactionEnd } from './lifecycle';
import type { SessionStatus } from './session-status';

/** 投递行被事件认领的时间容差：同文案且时刻相近 = 同一条消息（正常通道秒级）。 */
const CLAIM_MS = 10 * 60_000;

/**
 * 对话缓存（IndexedDB，分块）：重开弹窗先拿缓存即时出画，再被服务端那一页对账
 * 续接/替换——省掉每次开弹窗都等服务端那一趟。**时序由条目自带的 eventId 定**
 * （合并游标就是它），缓存只是同一批条目的提前副本，不引入第二事实源：过期条目
 * 按 eventId 被服务端页覆盖，投递行（pipe）恒现拉。
 *
 * 存储 24h 窗（用户裁决 2026-11-28）：条目带 `cachedAt`（到达本地时刻——翻页
 * 加载的历史也记到达，旧会话的历史一到就续窗，不会一刷新就丢翻过的数据）；
 * 超窗的块自动清掉，更早历史只能向上翻重新加载。分块按 eventId 段切（块键 =
 * 段尾 eventId）：写走单块增量（不再整包 stringify 上百条长正文），读按块拼回，
 * 清理整块删——IDB 异步读写不占主线程，配额也远大于 sessionStorage（原来写满
 * 即静默丢，翻阅历史攒多了就没了）。
 */
const CONV_CACHE_TTL_MS = 24 * 60 * 60_000;
/** 每块多少条（对齐 CONV_PAGE 的一页多一点，写放大最小）。 */
const CONV_CHUNK_MAX = 120;

const CONV_DB = 'weave-conv-cache';
const CONV_STORE = 'chunks';

const chunkKey = (sessionId: string, tailEventId: number): string => `${sessionId}|${tailEventId}`;

let dbPromise: Promise<IDBDatabase | null> | null = null;
function convDb(): Promise<IDBDatabase | null> {
  dbPromise ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(CONV_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(CONV_STORE)) req.result.createObjectStore(CONV_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** 缓存里的一条块：entries（含 cachedAt）+ 首次到达时刻（清理判据）。
 *  旁白条目（`narration: true` 类型标记）与事件条目同列表同窗，不另设字段。 */
interface ConvChunk {
  entries: ConvEntry[];
  firstCachedAt: number;
}

/** 到达时刻记账：进缓存前给没有 cachedAt 的条目盖上现在（pipe 行不进缓存）。 */
function stampCached(entries: readonly ConvEntry[]): ConvEntry[] {
  return stampArrived(entries);
}

/** 到达时刻记账（导出）：翻页加载的历史在并入 entries 前盖戳——旧会话的历史
 *  一到就续 24h 窗，不会一刷新就丢翻过的数据。已盖戳且无 pipe 的条目原引用
 *  返回（写盘每拍都过这里，全量克隆是纯浪费；引用同一性也利于下游 memo）。 */
export function stampArrived(entries: readonly ConvEntry[]): ConvEntry[] {
  if (!entries.some((e) => e.cachedAt === undefined || 'pipe' in e)) return entries as ConvEntry[];
  const now = Date.now();
  return entries.map((e) => {
    if (e.cachedAt !== undefined && !('pipe' in e)) return e;
    const { pipe: _pipe, ...rest } = e;
    return { ...rest, cachedAt: e.cachedAt ?? now };
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T> | IDBRequest<T>,
): Promise<T | null> {
  const db = await convDb();
  if (!db) return null;
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(CONV_STORE, mode);
      const store = tx.objectStore(CONV_STORE);
      let out: T | null = null;
      let innerError: unknown = null;
      // run 的整条 await 链（含链中再发的请求）都跑在事务存活期内——IDB 事务
      // 在微任务链走完且无 pending 请求才提交，回调链里续发请求是合法用法。
      Promise.resolve()
        .then((): T | Promise<T> | IDBRequest<T> => run(store))
        .then((v) => {
          out = ((v as T) ?? null) as T | null;
        })
        .catch((e) => {
          innerError = e;
        });
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(innerError ?? tx.error ?? new Error('idb aborted'));
    });
  } catch {
    return null; // 缓存是加速，不是功能
  }
}

/** 预取（会话行按下时调）：只热连接与块账，结果丢弃——use-conv-thread 打开时会
 *  正经读一遍。IDB open 首次最贵（~几十 ms），预取把它挪到点击装配之前。 */
export function prefetchConvCache(sessionId: string): void {
  void readConvCache(sessionId).catch(() => undefined);
}

/** 读：24h 内到达的块按 eventId 升序拼回（超窗块当作没有——下次写盘顺手清）。
 *  旁白条目（narration: true）与事件条目同列表拼回，调用方按类型标记拆账。
 *  键范围查询只拉本会话的块——全库 getAll 会把其他会话的块也反序列化一遍，
 *  会话越多开面板的读放大越重。 */
export async function readConvCache(sessionId: string): Promise<ConvEntry[] | null> {
  const cutoff = Date.now() - CONV_CACHE_TTL_MS;
  const range = sessionKeyRange(sessionId);
  const chunks = await withStore<Array<{ key: string; chunk: ConvChunk }>>('readonly', async (store) => {
    const [all, keys] = await Promise.all([
      idbReq(store.getAll(range) as IDBRequest<ConvChunk[]>),
      idbReq(store.getAllKeys(range) as IDBRequest<IDBValidKey[]>),
    ]);
    return all
      .map((chunk, i) => ({ chunk, key: String(keys[i]) }))
      // range 命中时前缀过滤是幂等冗余；IDBKeyRange 缺席回退全量时它兜底
      .filter(({ key, chunk }) => key.startsWith(`${sessionId}|`) && chunk.firstCachedAt > cutoff)
      .sort((a, b) => tailEventIdOf(a.key) - tailEventIdOf(b.key));
  });
  if (!chunks || chunks.length === 0) return null;
  // 播种签名账：读回时记下盘上现存块的签名——重载后的首写才能按签名对账、
  // 并删掉上一版页面留下的陈旧键（签名账是模块态，重载即空）。
  const sigs = new Map<string, string>();
  for (const c of chunks) sigs.set(c.key, chunkSigOf(c.chunk.entries));
  chunkSigs.set(sessionId, sigs);
  const seen = new Set<string>();
  const out: ConvEntry[] = [];
  for (const { chunk } of chunks) {
    for (const e of chunk.entries) {
      if (seen.has(e.key)) continue;
      seen.add(e.key);
      out.push(e);
    }
  }
  // 旁白条目（无 eventId 的补采段）不按事件序、按时刻归位：块序拼回只保证
  // 事件段单调，旁白夹在中间，读回来重排一次才与写盘前的 entries 同序。
  out.sort((a, b) => (a.eventId !== undefined && b.eventId !== undefined ? 0 : Date.parse(a.at) - Date.parse(b.at)));
  return out.length > 0 ? out : null;
}

function tailEventIdOf(key: string): number {
  const n = Number(key.split('|')[1]);
  return Number.isFinite(n) ? n : 0;
}

/** 本会话的块键范围（`sid|` 前缀闭区间）：读/写/清都只碰本会话的块。
 *  `IDBKeyRange` 缺席（非浏览器环境/测试 stub）回退 null = getAll 全量。 */
function sessionKeyRange(sessionId: string): IDBKeyRange | null {
  if (typeof IDBKeyRange === 'undefined') return null;
  return IDBKeyRange.bound(`${sessionId}|`, `${sessionId}|￿`, false, false);
}

/** 会话卡「有更新」判据：服务端已读位置早于最新一条助手侧消息（缺任一侧不亮）。
 *  已读位置可以落在用户开轮事件上（比上一条助手消息新），故用大小比较而非不等。 */
export function hasUpdateOf(
  lastReadEventId: number | null | undefined,
  lastMessageEventId: number | null | undefined,
): boolean {
  return (
    lastReadEventId != null &&
    lastMessageEventId != null &&
    lastMessageEventId > lastReadEventId
  );
}

/**
 * 写：条目按「连续同批到达段」切块（每段 ≤ CONV_CHUNK_MAX，键 = 段尾有事件的
 * eventId；补采条目（无 eventId）跟着前面的事件段走），每拍立即落盘。
 * 脏块签名：上一版签名相同的块不重 put（写放大从全量降到尾部脏块）；
 * 本会话签名账里没有的键 = 陈旧块（尾部键被新块取代/对账摘除的段）删掉。
 * 超窗块清理归 pruneConvCache（写路径不做全库扫描）。旁白条目
 * （narration: true 类型标记）与其他补采条目同一条路，不另设字段。
 */
/** 每会话上一版写盘的块签名（块键 → 内容签名）。模块级：跨写拍比对增量；
 *  重载即空（readConvCache 读回时播种），测试用 resetConvCacheSigs 清。 */
const chunkSigs = new Map<string, Map<string, string>>();

/** 测试口：清空签名账（模块级 Map 跨用例残留会让签名比对读到上一用例的账）。 */
export function resetConvCacheSigs(): void {
  chunkSigs.clear();
}

/** 块内容签名：条数 + 首尾键 + 正文长度和。同键条目被原地合并成更全版本时
 *  长度几乎必变；极端同长漏判只让旧版本多活一轮，下个键变化自愈。 */
function chunkSigOf(entries: readonly ConvEntry[]): string {
  let chars = 0;
  for (const e of entries) chars += e.text.length + (e.commandOutput?.length ?? 0);
  return `${entries.length}|${entries[0]?.key ?? ''}|${entries[entries.length - 1]?.key ?? ''}|${chars}`;
}

export function writeConvCache(sessionId: string, entries: readonly ConvEntry[]): void {
  const stamped = stampCached(entries);
  const cutoff = Date.now() - CONV_CACHE_TTL_MS;
  // 切块：以有 eventId 的条目为段界（它就是块键），无事件的补采条目并入当前段。
  const chunks: Array<{ key: string; chunk: ConvChunk }> = [];
  const seenKeys = new Set<string>();
  let cur: ConvEntry[] = [];
  let curTail = 0;
  let firstCachedAt = Number.POSITIVE_INFINITY;
  const flush = (): void => {
    if (cur.length === 0) return;
    const key = chunkKey(sessionId, curTail);
    if (seenKeys.has(key)) {
      // 段满断块后 curTail 未推进，后续纯补采段（无事件）会撞同一个键——
      // 并回同键块，绝不能整块覆盖（那会把刚写的整块顶掉）。
      chunks.find((c) => c.key === key)!.chunk.entries.push(...cur);
    } else {
      seenKeys.add(key);
      chunks.push({ key, chunk: { entries: cur, firstCachedAt } });
    }
    cur = [];
    firstCachedAt = Number.POSITIVE_INFINITY;
  };
  for (const e of stamped) {
    cur.push(e);
    firstCachedAt = Math.min(firstCachedAt, e.cachedAt ?? Date.now());
    if (e.eventId !== undefined) {
      curTail = e.eventId;
      if (cur.length >= CONV_CHUNK_MAX) flush();
    }
  }
  flush();
  const prevSigs = chunkSigs.get(sessionId);
  const nextSigs = new Map<string, string>();
  void withStore('readwrite', async (store) => {
    for (const c of chunks) {
      // 空的 firstCachedAt 兜底（理论不可达，防御 IDB 里残的旧形状）
      if (!Number.isFinite(c.chunk.firstCachedAt) || c.chunk.firstCachedAt < cutoff) {
        store.delete(c.key);
        continue;
      }
      const sig = chunkSigOf(c.chunk.entries);
      nextSigs.set(c.key, sig);
      if (prevSigs?.get(c.key) === sig) continue; // 未变的块不重写
      store.put(c.chunk, c.key);
    }
    // 上一版写过、这版没有的键 = 陈旧块（尾部键被新块取代/旁白被对账摘除）
    if (prevSigs) for (const k of prevSigs.keys()) if (!nextSigs.has(k)) store.delete(k);
    chunkSigs.set(sessionId, nextSigs);
  });
}

/**
 * 全量清理（会话全量落账时调）：**不活跃超 24h 的会话**（lastSeenAt 早于 cutoff）
 * 连对话内容整批删；活跃会话只删超到达窗的块。列表里没有的会话（已删）同批清。
 * 传 `null` = 拿不到会话账（理论不达，防御）时退回只按到达窗清。
 */
export async function pruneConvCache(aliveSessions: ReadonlyArray<{ sessionId: string; lastSeenAt: string }> | null): Promise<void> {
  const cutoff = Date.now() - CONV_CACHE_TTL_MS;
  await withStore('readwrite', async (store) => {
    const [all, keys] = await Promise.all([
      idbReq(store.getAll() as IDBRequest<ConvChunk[]>),
      idbReq(store.getAllKeys() as IDBRequest<IDBValidKey[]>),
    ]);
    const idle = new Set(
      (aliveSessions ?? [])
        .filter((s) => Date.parse(s.lastSeenAt) < cutoff)
        .map((s) => s.sessionId),
    );
    const alive = aliveSessions ? new Set(aliveSessions.map((s) => s.sessionId)) : null;
    for (let i = 0; i < all.length; i++) {
      const sid = String(keys[i]).split('|')[0] ?? '';
      const staleArrival = (all[i]!.firstCachedAt ?? 0) < cutoff;
      if (staleArrival || (alive !== null && (!alive.has(sid) || idle.has(sid)))) {
        store.delete(keys[i]!);
      }
    }
  });
}

/** 消息状态徽标（在途 = 冷色，终态 = 绿/红）。 */
export const STATUS_BADGE: Record<SessionMessageRow['status'], string> = {
  pending: 'bg-amber-900/40 text-amber-300',
  opening: 'bg-violet-900/40 text-violet-300',
  delivering: 'bg-sky-900/40 text-sky-300',
  running: 'bg-sky-900/40 text-sky-300',
  injected: 'bg-sky-900/40 text-sky-300',
  delivered: 'bg-emerald-900/40 text-emerald-300',
  succeeded: 'bg-emerald-900/40 text-emerald-300',
  failed: 'bg-red-900/40 text-red-300',
  timeout: 'bg-red-900/40 text-red-300',
};
export const STATUS_KEY: Record<
  SessionMessageRow['status'],
  | 'tasks.msgStatusQueued'
  | 'tasks.msgStatusOpening'
  | 'tasks.msgStatusDelivering'
  | 'tasks.msgStatusRunning'
  | 'tasks.msgStatusInjected'
  | 'tasks.msgStatusDelivered'
  | 'tasks.msgStatusSucceeded'
  | 'tasks.msgStatusFailed'
  | 'tasks.msgStatusTimeout'
> = {
  pending: 'tasks.msgStatusQueued',
  opening: 'tasks.msgStatusOpening',
  delivering: 'tasks.msgStatusDelivering',
  running: 'tasks.msgStatusRunning',
  injected: 'tasks.msgStatusInjected',
  delivered: 'tasks.msgStatusDelivered',
  succeeded: 'tasks.msgStatusSucceeded',
  failed: 'tasks.msgStatusFailed',
  timeout: 'tasks.msgStatusTimeout',
};

/** 队列里的状态文案：已送达的行**还没落进对话**（气泡随会话自己的 UPS 事件来），
 *  在队列里标「已送达」自相矛盾——那是对话气泡上的事，这里它叫「已发出」。
 *  已回执的命令行（`/compact` 之类）更进一步：内建命令没有气泡，宿主后续事件
 *  即「已执行」的旁证——标「已执行」，别让它顶着「已发出」挂到行消失。 */
export const queueStatusKey = (
  m: Pick<SessionMessageRow, 'status' | 'acked'>,
): (typeof STATUS_KEY)[SessionMessageRow['status']] | 'tasks.msgStatusSent' | 'tasks.msgStatusExecuted' => {
  if (m.status === 'delivered') return m.acked === true ? 'tasks.msgStatusExecuted' : 'tasks.msgStatusSent';
  return STATUS_KEY[m.status];
};

/** 自动清除的倒计时读数：mm:ss（窗口以分钟计，看秒才像在走）。 */
export function countdownLabel(releaseAt: string, now: number): string {
  const total = Math.ceil(Math.max(0, Date.parse(releaseAt) - now) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** 对话条目：用户投递的 prompt、每轮 Stop 的最终总结，或一枚压缩分隔（不是
 *  对话内容，只标「上下文在这里断过一次」——正文恒空）。 */
export interface ConvEntry {
  key: string;
  /** 事件 id（向上翻页的游标锚）；只在尾巴上的投递行没有。 */
  eventId?: number;
  role: 'user' | 'assistant' | 'compaction';
  at: string;
  text: string;
  /** weave 投递的（直投或中继）：正文里的运输装饰已摘掉，改在气泡上呈现 tag。 */
  fromWeave?: boolean;
  /** 中继壳里的发送方名（非 weave = 别的会话自己发的 CC 会话间消息）。 */
  fromName?: string | null;
  /** 开轮来源（转录 turnOrigin）：scheduled = 定时任务触发——气泡换色 + tag
   *  （与跨会话消息气泡同文法）；human/缺席 = 用户手敲（缺省形态）。 */
  origin?: string;
  /** 认领到的投递行：状态/回执/重发挂在气泡上，不另起一条。 */
  pipe?: SessionMessageRow;
  /** 随附文件（挂在开轮事件上；图出缩略图，其余出文件行）。 */
  attachments?: UploadFile[];
  /** 这一轮以失败收尾（`lifecycle.closeFailed`）：正文是宿主报的错，不是回答。 */
  failed?: boolean;
  /** 计划模式交出的计划正文（不是某轮的收尾总结，单独标出来给人批阅）。 */
  plan?: boolean;
  /** 阻塞提问前模型写下的说明（转录里认的，没有自己的事件）。 */
  preQuestion?: boolean;
  /** 旁白：转录补采的中间 assistant 输出（Stop.lam 之外的段落，没有自己的事件）。 */
  narration?: boolean;
  /** 曾是旁白段、被升格为回答气泡（显式轮次末段）：收尾 Stop 还没落时它仍是
   *  「过程输出」——「生成中…」判据认它，别当已回话。 */
  narrated?: boolean;
  /** 转录行标识（claude = 行 uuid）：key/去重用；宿主没带 → 缺省（key 按时刻生成）。 */
  uuid?: string;
  /** 显式轮次（claude 转录 turnPosition 透传）：旁白轮归属与「回答段」判定用。 */
  promptIndex?: number;
  turnIndex?: number;
  /** 该段 API usage（转录行 message.usage；in 含 cache）：气泡时间旁的 token 读数。 */
  tokens?: { in: number; out: number };
  /** 已被回退（宿主 rewind 把这段对话退掉了）：置灰保留展示，不参与「最新回复」。 */
  rewound?: boolean;
  /** 命令执行回显（内建命令没有 hook 事件，正文来自转录）：气泡里摆成胶囊 + 输出。 */
  commandOutput?: string;
  /** MCP App widget 附着（该轮 MCP 工具调用带 App 界面的；withWidgets 按时刻落轮）。 */
  widgets?: WidgetAttach[];
  /** 命令回显的触发符（缺省 `/`）：bash 模式（`!`）的气泡染品红——与输入框的
   *  bash 形态同色，一眼看出这条是宿主本地执行的命令、不是发给模型的 prompt。 */
  commandSigil?: '/' | '!';
  /** 用户的作答回显（阻塞问答落定笔里解析的；hook 域没有 UPS，这段没有事件）。 */
  answer?: boolean;
  /** 到达本地缓存的时刻（ms）：24h 清理窗口按它计——翻页加载的历史也记到达，
   *  不按消息自身时刻（旧会话的历史一到就续 24h，不会一刷新就丢翻过的数据）。 */
  cachedAt?: number;
}

/**
 * 事件 → 对话条目：只认开轮（用户 prompt 原文）与闭轮（Stop 携带的最终
 * assistant 消息）两类事件，外加**压缩分隔**（该 harness 的压缩收尾笔，见
 * `HARNESS_COMPACTION`——历史上哪里断过上下文，是读长会话时最想知道的一件事）。
 * 工具调用、通知、会话标记都不是对话，中间的 assistant 输出也不进——转录在
 * 会话自己那边，这里只要每轮的收尾总结。
 * prompt 原文先剥运输装饰（直投标记 / 中继壳 / 壳内单向注记）：装饰不是内容，
 * 留着既在气泡里露馅，也和投递行的原文对不上（同一条消息会显示两遍）。
 */
export function conversationOf(
  events: readonly HookEventRow[],
  lifecycle: HarnessLifecycle,
  harness?: string | null,
): ConvEntry[] {
  const out: ConvEntry[] = [];
  for (const e of events) {
    if (isCompactionEnd(harness, e.eventType, rawOf(e).source)) {
      out.push({ key: `e${e.id}`, eventId: e.id, role: 'compaction', at: e.createdAt, text: '' });
    } else if (e.eventType === lifecycle.open) {
      // 子代理返回通知不是人发的 prompt（分组同口径丢弃）
      if (taskNotificationOf(e)) continue;
      const raw = promptOf(e);
      if (!raw) continue;
      const { text, fromWeave, fromName } = stripPromptDecor(raw);
      out.push({
        key: `e${e.id}`,
        eventId: e.id,
        role: 'user',
        at: e.createdAt,
        // `[Image #N]` 占位记号**保留在正文里**：气泡按它把图内联回原位置
        // （渲染层把记号换成缩略图），大预览行照旧挂在气泡上。
        text,
        fromWeave,
        fromName,
        // 定时任务/跨会话注入等非人类来源（转录 turnOrigin 对齐）：气泡换色 + tag。
        ...(e.turnOrigin && e.turnOrigin !== 'human' ? { origin: e.turnOrigin } : {}),
        ...(e.images?.length ? { attachments: e.images } : {}),
      });
    } else if (lifecycle.close.includes(e.eventType)) {
      const text = turnSummaryOf(e);
      if (text)
        out.push({
          key: `e${e.id}`,
          eventId: e.id,
          role: 'assistant',
          at: e.createdAt,
          text,
          // 失败收尾（claude = StopFailure）的正文是宿主报的 API 错误：它长得像
          // 回答、位置也在回答那儿，不标出来就只能当普通回复读。
          ...(lifecycle.closeFailed.includes(e.eventType) ? { failed: true } : {}),
        });
    }
  }
  return out;
}

/** 按轮取数的窗口（改动汇总的取数范围）：锚及其后第一条回复的 `at` 为上界、
 *  锚之前最近一条回复的 `at` 为下界——同一轮里的气泡算出同一个窗口。全程没有
 *  回复条目 → 双 null = 退化为「全部」。轮界只认**带事件的**回复（Stop 收尾，
 *  有 eventId）：旁白/计划/提问前说明这些转录补采的 assistant 气泡没有事件、
 *  时刻插在轮次中间——把它们当轮界，本轮的 since 会被拉近到几秒前的旁白段上，
 *  窗口整个错位（2026-11-04 实测）。 */
export function editsWindowOf(
  entries: readonly ConvEntry[],
  key: string,
): { since: string | null; until: string | null } {
  const idx = entries.findIndex((e) => e.key === key);
  if (idx < 0) return { since: null, until: null };
  let until: string | null = null;
  for (let i = idx; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.role === 'assistant' && e.eventId !== undefined && !e.preQuestion && !e.plan) {
      until = e.at;
      break;
    }
  }
  let since: string | null = null;
  for (let i = idx - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.role === 'assistant' && e.eventId !== undefined && !e.preQuestion && !e.plan) {
      since = e.at;
      break;
    }
  }
  return { since, until };
}

/**
 * 文案归一（`claims` 的比对形态）：会话那侧的原文外面会被加东西（`stripPromptDecor`
 * 剥的那些）——剥掉、折叠空白，两侧才是同一形态（服务端回执比对是同一条规则，
 * 见 `message-deliverer.ts` 的 normalizePromptText；它另外只剥壳、不剥注记，
 * 因为那边是包含匹配）。
 */
function normalizeText(text: string): string {
  return stripPromptDecor(text).text
    // 宿主把超长 paste 段折成 `<pasted_content id>` 标记（两侧各塞一个换行）——
    // 不剥它，长粘贴消息的气泡永远认领不到自己的投递行（2026-12-09 实测）。
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 归一结果记账（WeakMap 按 entry 引用）：attachDeliveries 每拍对每条 user 正文
 *  跑两个正则全文扫描，entries 各拍间引用本就保持同一性——同一 entry 只算一次。 */
const normalizedTexts = new WeakMap<ConvEntry, string>();
function normalizedTextOf(entry: ConvEntry): string {
  let hit = normalizedTexts.get(entry);
  if (hit === undefined) {
    hit = normalizeText(entry.text);
    normalizedTexts.set(entry, hit);
  }
  return hit;
}

/** 会话那侧把随图的路径换成这个占位（与服务端回执比对剥的是同一个记号）。 */
const IMAGE_MARKER = /\[Image #\d+\]/gi;

/** 正文切段的一节：文本段或内联图。 */
export type ImageSeg = { kind: 'text'; text: string } | { kind: 'image'; image: UploadFile };

/**
 * 正文按 `[Image #N]` 占位记号切段：记号处内联回对应的图（`images[i]` 按出现
 * 顺序对应），其余是文本段。记号比图多的尾段照常给文本；图比记号多时多余的
 * 图不内联（大预览行里还有）。**只对带图条目用**——没图的条目记号是死文本
 * （宿主没真的配上图），照原样显示。
 *
 * 记号的位置是宿主给的：claude 粘贴处理器把独立成行的图片路径抽出转图后，
 * `[Image #N] ` 记号与剩余文本**先后都插在光标点**（2.1.296 取证）⇒ 记号恒聚在
 * 消息开头，不管原路径写在句中还是句尾。气泡按记号位置渲染 = 忠实还原宿主
 * TUI 里用户看到的形态（图在开头），不是 weave 丢了位置。
 */
export function imageMarkerSegments(text: string, images: readonly UploadFile[]): ImageSeg[] {
  if (images.length === 0) return [{ kind: 'text', text }];
  const out: ImageSeg[] = [];
  let at = 0;
  let n = 0;
  for (const m of text.matchAll(IMAGE_MARKER)) {
    if (m.index! > at) out.push({ kind: 'text', text: text.slice(at, m.index) });
    if (n < images.length) out.push({ kind: 'image', image: images[n]! });
    else out.push({ kind: 'text', text: m[0] });
    n += 1;
    at = m.index! + m[0].length;
  }
  if (at < text.length) out.push({ kind: 'text', text: text.slice(at) });
  return out;
}

/**
 * 投递行原文按图片路径切段（web 发的带图消息用）：占位胶囊原地展开，路径在
 * 原文里的位置就是用户摆的位置。宿主粘贴处理会把独立成行的图片路径抽走转图、
 * `[Image #N]` 记号聚到消息开头（见上）——会话侧正文已丢位置，投递行存的用户
 * 原文里位置完好，按它切段才能把图内联回用户摆的地方。认不出任何路径返回
 * null（调用方退回记号切段，图归预览行）。
 */
export function pipePathSegments(pipeText: string, images: readonly UploadFile[]): ImageSeg[] | null {
  const spots = images
    .flatMap((image) => (image.path ? [{ image, at: pipeText.indexOf(image.path) }] : []))
    .filter((s) => s.at >= 0)
    .sort((a, b) => a.at - b.at);
  if (spots.length === 0) return null;
  const out: ImageSeg[] = [];
  let at = 0;
  for (const spot of spots) {
    if (spot.at > at) out.push({ kind: 'text', text: pipeText.slice(at, spot.at) });
    out.push({ kind: 'image', image: spot.image });
    at = spot.at + spot.image.path!.length;
  }
  if (at < pipeText.length) out.push({ kind: 'text', text: pipeText.slice(at) });
  return out;
}

/**
 * 渲染块引用行（weave 渲染块协议）。行级解析的唯一实现在 core
 * `parseVisualizationRef`——web 运行时不能 import core 值（import type 纪律，
 * lifecycle.ts 同款说辞），此处是它的**声明式镜像**（常量 + 解析骨架逐行对应；
 * 改 core 侧判据须同步这里）：U+E200 + `visualize` + U+E202 + JSON + 可选
 * U+E201，独立成行出现在 assistant 最终回复里，指向 HTML fragment 绝对路径。
 */
const VIZ_REF_PREFIX = '\u{e200}visualize\u{e202}';
const VIZ_REF_SUFFIX = '\u{e201}';
/**
 * 同义写法（镜像自 core 的 `referencePrefixAliases` / `referenceSuffixAliases`）：
 * 模型实测会把三枚私有区字符整组写成 LANGUAGE TAG 区（U+E200→U+E0000、
 * U+E202→U+E0001、U+E201→U+E0002）——屏上全不可见、语义一致，认不出整块就
 * 静默退化成普通文本（2026-10-30 转录实测，9/9 行如此）。
 */
const VIZ_REF_PREFIXES = [
  VIZ_REF_PREFIX,
  '\u{e0000}visualize\u{e0001}',
  'U+E200visualizeU+E202',
  'visualize',
] as const;
/**
 * 带协议标记（PUA / LANGUAGE TAG）的那两种前缀：出现即「这是一条引用行」，
 * 坏行也照此认出（渲染成不可用占位，别让用户只看到一串乱码）。
 * 裸 `visualize` 不算标记——正文里提到语法的情形太多，须 JSON 合法才成立。
 */
const VIZ_MARKED_PREFIXES = [VIZ_REF_PREFIX, '\u{e0000}visualize\u{e0001}', 'U+E200visualizeU+E202'] as const;
const VIZ_REF_SUFFIXES = [VIZ_REF_SUFFIX, '\u{e0002}', 'U+E201'] as const;

/** 渲染块引用（引用行解析产物）：fragment 文件绝对路径 + 可选标题/宽幅。 */
export interface VisualizeRef {
  path: string;
  title?: string;
  mode?: 'wide';
}

/** 对话正文切段的一节：文本段、渲染块，或「认出了引用行但用不了」（坏 JSON / 缺 path）。 */
export type VizSeg =
  | { kind: 'text'; text: string }
  | { kind: 'viz'; ref: VisualizeRef }
  | { kind: 'vizUnavailable' };

/** 引用行 → ref；认不出（JSON 坏 / 缺 path / path 非字符串）返回 null，调用方当普通文本。 */
function visualizeRefOf(line: string): VisualizeRef | null {
  const prefix = VIZ_REF_PREFIXES.find((p) => line.startsWith(p));
  if (!prefix) return null;
  return refFromBody(line.slice(prefix.length));
}

/**
 * 行内含字面转义形前缀 → 从那里截到行尾解析（前缀是可见 ASCII，模型实测会把
 * 引用行接在正文后面：「……顺序为 ①–⑨，U+E200visualizeU+E202{…}」——整行
 * startsWith 落空就退化成普通文本，2026-11-17 实测）。只对字面转义形做行内
 * 提取：真 PUA 形是隐形字符，正文里粘贴示例的概率高，不放宽。
 */
function visualizeInlineRefOf(line: string): VisualizeRef | null {
  const marked = ['U+E200visualizeU+E202', VIZ_REF_PREFIX, '\u{e0000}visualize\u{e0001}'] as const;
  const prefix = marked.find((p) => line.includes(p));
  if (!prefix) return null;
  return refFromBody(line.slice(line.indexOf(prefix) + prefix.length));
}

function refFromBody(body: string): VisualizeRef | null {
  const suffix = VIZ_REF_SUFFIXES.find((s) => body.endsWith(s));
  if (suffix) body = body.slice(0, -suffix.length);
  try {
    const parsed = JSON.parse(body) as { path?: unknown; title?: unknown; mode?: unknown };
    if (typeof parsed.path !== 'string' || !parsed.path) return null;
    return {
      path: parsed.path,
      ...(typeof parsed.title === 'string' && parsed.title ? { title: parsed.title } : {}),
      ...(parsed.mode === 'wide' ? { mode: 'wide' as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * markdown 代码围栏内的行（含围栏行本身）：那里的引用行是**字面示例**（文档、
 * 教学、贴代码），不触发渲染。开围栏认 ``` / ~~~（可带语言标识），闭合须同字符
 * 且长度不短于开围栏、且整行只有围栏字符——与 CommonMark 同口径的近似。
 */
function codeFenceMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let open: { ch: string; len: number } | null = null;
  for (const line of lines) {
    const t = line.trim();
    const m = /^(`{3,}|~{3,})/.exec(t);
    if (!open && m) {
      open = { ch: m[1]![0]!, len: m[1]!.length };
      mask.push(true);
      continue;
    }
    if (open && m && m[1]![0] === open.ch && m[1]!.length >= open.len && t === m[1]) {
      open = null;
      mask.push(true);
      continue;
    }
    mask.push(open != null);
  }
  return mask;
}

/**
 * assistant 正文按渲染块引用行切段：引用行整行替换成 viz 段（气泡里渲染成
 * sandbox iframe），其余是文本段。**带协议标记（PUA / LANGUAGE TAG）的坏行**
 * （JSON 认不出 / 缺 path）渲染成不可用占位——用户能区分「协议行没被识别」与
 * 「识别了但用不了」；裸 `visualize` 形识别不到就还是普通文本（正文里提到语法
 * 太常见）。代码围栏内一律不认。**只对 assistant 条目用**（引用行只出现在最终回复）。
 */
export function visualizeSegments(text: string): VizSeg[] {
  const lines = text.split('\n');
  const inFence = codeFenceMask(lines);
  const out: VizSeg[] = [];
  let buf: string[] = [];
  const flush = (): void => {
    if (buf.length) {
      out.push({ kind: 'text', text: buf.join('\n') });
      buf = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!inFence[i]) {
      const ref = visualizeRefOf(t) ?? visualizeInlineRefOf(t);
      if (ref) {
        flush();
        out.push({ kind: 'viz', ref });
        continue;
      }
      if (VIZ_MARKED_PREFIXES.some((p) => t.startsWith(p))) {
        flush();
        out.push({ kind: 'vizUnavailable' });
        continue;
      }
    }
    buf.push(lines[i]!);
  }
  flush();
  return out;
}

/** 正文里有没有渲染块引用行（渲染层零开销短路用）。 */
export function hasVisualizeRef(text: string): boolean {
  const lines = text.split('\n');
  const inFence = codeFenceMask(lines);
  return lines.some((line, i) => {
    if (inFence[i]) return false;
    const t = line.trim();
    return (
      VIZ_MARKED_PREFIXES.some((p) => t.startsWith(p)) ||
      // 字面转义形是可见 ASCII：行中（前面带正文）也认
      t.includes('U+E200visualizeU+E202') ||
      // 裸 `visualize` 太常见，只认「单独一行且紧跟 `{`」——成立与否在分段的 JSON 校验里
      /^visualize\{/.test(t)
    );
  });
}

/** 剥掉全部渲染块引用行（HTML 导出与分享图片用——私有区字符在那两种载体里是乱码）。
 *  带标记的坏行也剥（同样有乱码），代码围栏内的原样保留。 */
export function stripVisualizeRefs(text: string): string {
  const lines = text.split('\n');
  const inFence = codeFenceMask(lines);
  return lines
    .filter((line, i) => {
      if (inFence[i]) return true;
      const t = line.trim();
      return !(
        visualizeRefOf(t) ||
        visualizeInlineRefOf(t) ||
        VIZ_MARKED_PREFIXES.some((p) => t.startsWith(p))
      );
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 投递行与事件条目是不是同一条消息（归一后全等）。`entryNormalized` 已由调用方
 *  归一（WeakMap 记账，同一 entry 只算一次）。带图的放宽一档：claude 的
 *  粘贴处理会把多行文本的 chunk 用空串连起来，且正文里的图会变成 `[Image #N]`
 *  占位——不剥占位就永远认领不到，同一条消息会显示两遍（一遍真气泡、一遍停在
 *  投递样式上）。占位胶囊原地展开的图片路径行（`rowPaths` 里那些）在会话那侧
 *  同样被换成占位记号，归一时一并剥掉。 */
function claims(entryNormalized: string, rowText: string, rowPaths: readonly string[] = []): boolean {
  const a = entryNormalized;
  const b = normalizeText(rowText);
  if (a === b) return true;
  if (rowPaths.length === 0) return false;
  const drop = (s: string): string =>
    s
      .replace(IMAGE_MARKER, '')
      .replace(
        new RegExp(
          rowPaths
            .filter((p) => p)
            .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('|'),
          'g',
        ),
        '',
      )
      .replace(/\s+/g, '');
  return drop(a) === drop(b);
}

/**
 * 投递行归位：同文案、时刻相近的事件条目认领它（气泡上挂状态/回执点，不重复渲染）；
 * **认领不到的不进对话**——对话里的气泡只能是会话真说过的话（hook 事件），
 * 还没送出去 / 送失败 / 被暂扣的行混进来就是凭空多一条消息。它们归 `outbox`，
 * 在对话尾巴上**当最新那几条气泡**摆着（虚线框 = 还没落定）——**已送达、气泡还
 * 没来的也在里面**：那一段正是「发出去了、还没落进对话」的过程，抹掉它新发的
 * 消息就凭空消失一下再冒出来。可见期由服务端给，本视图不另设窗口。
 */
export function attachDeliveries(
  entries: readonly ConvEntry[],
  deliveries: readonly SessionMessageRow[],
): { thread: ConvEntry[]; outbox: SessionMessageRow[] } {
  const taken = new Set<string>();
  const claim = (entry: ConvEntry): SessionMessageRow | undefined => {
    // 回执记下了它命中的那条开轮事件 = 同一条消息的确定答案，不必比文案：重发只
    // 补的那记回车提交的是**整个输入框**（用户在终端里又敲了别的字），投递行记的
    // 原文与真正提交的文本可以差出一大截，比文案就永远认领不到、同一条显示两遍。
    if (entry.eventId !== undefined) {
      // 同一条 UPS 可能核销多条在途（宿主把连着发的几条合成一次提交）：它们全归
      // 这一条气泡，谁也不再留在队列尾巴上。
      const exact = deliveries.filter((m) => !taken.has(m.id) && m.ackedEventId === entry.eventId);
      if (exact.length > 0) {
        for (const m of exact) taken.add(m.id);
        return exact[0];
      }
    }
    let best: SessionMessageRow | undefined;
    let bestGap = CLAIM_MS;
    const entryAt = Date.parse(entry.at);
    for (const m of deliveries) {
      if (taken.has(m.id)) continue;
      // 时刻预滤提到文案比对之前：正则全文扫描是链里最贵的一笔，时刻窗外的
      // 候选（通常把候选降到 0–1 条）不必比。
      if (Math.abs(Date.parse(m.at) - entryAt) >= CLAIM_MS) continue;
      if (!claims(normalizedTextOf(entry), m.text, (m.attachments ?? []).map((a) => a.path ?? ''))) continue;
      const gap = Math.abs(Date.parse(m.at) - entryAt);
      if (gap < bestGap) {
        best = m;
        bestGap = gap;
      }
    }
    if (best) taken.add(best.id);
    return best;
  };
  const out: ConvEntry[] = entries.map((entry) => {
    if (entry.role !== 'user') return entry;
    const pipe = claim(entry);
    return pipe ? { ...entry, pipe } : entry;
  });
  // 没被气泡认领的一律留在队列里：「已送达」只说明交给了会话，不代表它已落进对话
  // （气泡随会话自己的 UPS 事件来）。认领即退场，同一条消息不会两处都露。
  const outbox = deliveries
    .filter((m) => !taken.has(m.id) && !supersededCommand(m, entries))
    .sort((a, b) => a.at.localeCompare(b.at));
  return { thread: out, outbox };
}

/**
 * 会话行终端按钮的状态：本地这次点击的反馈优先（loading/success），否则看服务端
 * 正在为它拉起终端——消息投递前会对判死的目标走 `ensureOpen`（最长 15s），那期间
 * 按钮必须转圈并禁用，否则再点一次会 spawn 第二个 resume 抢同一会话。
 */
/** Web 终端可用性：有活实例 = live；没在跑、转录还在 = resume（点了就地恢复）；
 *  正跑在外部终端里 = busy（PTY 接不过来）；转录没了/不支持 resume = gone。 */
export type WebTerminalAvailability = 'live' | 'resume' | 'busy' | 'gone';

export function webTerminalAvailabilityOf(row: {
  webInstanceId?: string | null;
  pidAlive?: boolean | null;
  canOpenTerminal?: boolean;
  transcriptPresent?: boolean | null;
}): WebTerminalAvailability {
  if (row.webInstanceId) return 'live';
  if (row.pidAlive) return 'busy';
  if (row.canOpenTerminal === false || row.transcriptPresent === false) return 'gone';
  return 'resume';
}

export function openTerminalStateOf(fbState: ActionState, opening: boolean): ActionState {
  if (fbState !== 'idle') return fbState;
  return opening ? 'loading' : 'idle';
}

/**
 * 已执行的内建命令（宿主不回 UPS，`ackedEventId` 空）只是「这条执行过了」的短时
 * 回执。后面又来了用户 prompt ⇒ 它早已完成、也不该再占着对话尾巴的最新位置
 * （/rewind 之后新 prompt 下面还挂着一条「已执行 /rewind」）。它们没有认领事件可
 * 退场，只能按后继 prompt 撤。
 */
function supersededCommand(
  m: SessionMessageRow,
  entries: readonly ConvEntry[],
): boolean {
  if (m.status !== 'delivered' || m.acked !== true || m.ackedEventId != null) return false;
  const at = Date.parse(m.at);
  return entries.some((e) => e.role === 'user' && Date.parse(e.at) > at);
}

/** 还没落定的本地乐观行（发送那一拍插的；服务端可见列表里可能还没有它）。 */
/** 乐观行的最长驻留：超过它服务端还没接住（POST 丢了 / 行没建起来），就地清掉
 *  ——挂着一条永远「排队中」的僵尸比短暂消失更误导（2026-11-07 实测）。 */
const LOCAL_OPTIMISTIC_TTL_MS = 60_000;

function isLocalOptimistic(
  m: SessionMessageRow,
  sessionId: string,
  now: number,
): boolean {
  if (!(m.sessionId === sessionId && m.id.startsWith('local:'))) return false;
  if (m.status !== 'pending' && m.status !== 'opening') return false;
  // 超龄自清：浏览器时钟与 daemon 时钟无关紧要——期限从「行的出生时刻」起算，
  // 出生那一刻时钟差已经定死，60s 内时钟漂不出一个可感知的量。
  const age = now - Date.parse(m.at);
  return Number.isFinite(age) && age < LOCAL_OPTIMISTIC_TTL_MS;
}

/**
 * 全量刷新时保住还没落定的乐观行：拉起会话最长 15s 才真正投递，这期间服务端
 * 的可见列表里根本没有这条消息——整包替换会把刚发出去的气泡吞掉，等真正入队
 * 才又冒出来。服务端出现同文案的行即让位（此后照常由 ackedEventId/同文案认领
 * 接上气泡）；同文案连发按「一条服务端行只接一条乐观行」配对，不会把后一条提前
 * 顶掉。**不比时刻**：`m.at` 是浏览器钟、`r.at` 是 daemon 钟，两钟有差时
 * `r.at >= m.at` 永不成立 → 乐观行（「排队中」）与服务端行并排挂着，正是
 * 「发一条多出一条排队中」的来历。文案相同 + 服务端行在列表里 = 就是那条，
 * 让位不会错——比它早的同文案行（历史消息）只会出现在有 older 会话的列表里，
 * 而乐观行出生时列表里不可能有「未来的历史」。
 */
export function withLocalOptimistic(
  prev: readonly SessionMessageRow[] | null,
  rows: readonly SessionMessageRow[],
  sessionId: string,
  now: number = Date.now(),
): SessionMessageRow[] {
  const local = (prev ?? []).filter((m) => isLocalOptimistic(m, sessionId, now));
  if (local.length === 0) return [...rows];
  const claimed = new Set<string>();
  const kept = local.filter((m) => {
    const hit = rows.find((r) => !claimed.has(r.id) && r.text === m.text);
    if (hit) {
      claimed.add(hit.id);
      return false;
    }
    return true;
  });
  return kept.length > 0 ? [...rows, ...kept] : [...rows];
}

/** 能不能从队列里移除。**在飞的 delivering 也能删**——投递卡住时它就是队头，压着
 *  后面每一条都发不出去，不给动手就永远解不开（删除会连泵闸一起解除，服务端那条
 *  落定回调发现行没了即收手）。running 删不掉：编排域的一条真实子进程，删行只是把
 *  活着的进程藏起来。**已发出且拿到回执（delivered + acked）删不掉**——会话那边
 *  已经收到了、气泡随后就来，删掉等于假装撤回一条已经进了对话的消息。**没回执的
 *  已发出行能删**：它正是压着整队的成因行，等到闸超时才有按钮等于把人锁住，而这一
 *  条多半压根没进去，留着只是化石。 */
export function removableOf(m: SessionMessageRow): boolean {
  if (m.status === 'running') return false;
  // 本地乐观行（含正在拉起被引用的会话的 opening）：还没进服务端队列，
  // 删除会打到不存在的 id
  if (m.status === 'opening' || m.id.startsWith('local:')) return false;
  if (m.status === 'delivered') {
    // 已回执但没有认领事件 = 宿主自己执行的内建命令（/rewind 之类），永远不会有
    // 气泡来接它；留着只会占在对话尾巴上，给手动移除。
    return m.acked !== true || m.ackedEventId == null;
  }
  return true;
}

/** 历史过滤：全部 / 我 / 宿主回复 / 其他会话投递（角色 + 来源即过滤键）。 */
export type ConvFilter = 'all' | 'user' | 'assistant' | 'remote';

export const CONV_FILTERS = ['all', 'user', 'assistant', 'remote'] as const;

/** 别的会话投递进来的 prompt：中继壳带 `from-name`，且不是 weave 自己发的
 *  （weave 投递=用户经 dashboard 发话，仍算「我」）。它照样是 user 角色，
 *  但发话的不是用户——不单列就会被算进「我」。 */
export function isRemotePrompt(e: ConvEntry): boolean {
  return e.role === 'user' && e.fromName != null && e.fromWeave !== true;
}

/** 尾上的「回复还在路上」= 压缩中（与尾条是谁无关），或这一轮开着而尾条还是
 *  「我刚说的那句」/ 压缩收尾分隔——自动压缩常打断在一轮中间，收尾笔一落尾条
 *  就从 user 变成 compaction，不认它这一轮会一直不显「生成中…」。 */
export function isGenerating(
  status: SessionStatus | undefined,
  tailRole: ConvEntry['role'] | undefined,
): boolean {
  return (
    status === 'compacting' ||
    (status === 'running' && (tailRole === 'user' || tailRole === 'compaction'))
  );
}

/** 尾条是过程输出（narrated 升格段 / 仍折叠的 narration 段）=「转录里已见、闭轮
 *  事件还没落」的输出：running 下压尾不算回话——否则流式期间（尤其轮次继承断链、
 *  段走降级路径留在叠层里时）尾条一变成旁白，状态条就消失（用户以为卡住了）。 */
export function isNarrating(
  entry: ConvEntry | undefined,
): boolean {
  return entry?.role === 'assistant' && (entry.narrated === true || entry.narration === true);
}

/** 尾条是一次失败收尾（宿主把 API 报错当闭轮事件送来）→ 尾巴上那行要换成它报的
 *  错：这一轮已经结束了，不是还在生成，也不是什么都没发生。队列里还有没送出去的
 *  行时不算——那行才是「最新的一件事」，把上一条的错摆在它下面会读成它失败了。 */
export function failedTail(
  thread: readonly ConvEntry[],
  hasQueued: boolean,
): ConvEntry | null {
  const tail = thread[thread.length - 1];
  return !hasQueued && tail?.failed === true ? tail : null;
}

/** 命令执行记录插进对话流（按时刻定位；与事件条目同一条时间线）。
 *  weave 代发的引导命令（`/tui fullscreen`，headless spawn 的防闪烁注入）不是
 *  用户说的话——不插气泡（历史转录里已落的也不补显）。 */
export function withCommands(
  entries: readonly ConvEntry[],
  executions: readonly CommandExecutionRow[] | null,
): ConvEntry[] {
  if (!executions || executions.length === 0) return [...entries];
  const out = [...entries];
  for (const x of executions) {
    if ((x.sigil ?? '/') === '/' && x.name === 'tui' && x.args?.trim() === 'fullscreen') continue;
    const sigil = x.sigil ?? '/';
    const entry: ConvEntry = {
      key: `x${x.at}:${x.name}`,
      role: 'user',
      at: x.at,
      text: `${sigil}${x.name}${x.args ? ` ${x.args}` : ''}`,
      ...(x.output ? { commandOutput: x.output } : {}),
      ...(sigil === '!' ? { commandSigil: '!' as const } : {}),
    };
    const at = out.findIndex((e) => e.at > x.at);
    if (at < 0) out.push(entry);
    else out.splice(at, 0, entry);
  }
  return out;
}

export function filterThread(
  thread: readonly ConvEntry[],
  filter: ConvFilter,
): ConvEntry[] {
  if (filter === 'all') return [...thread];
  if (filter === 'remote') return thread.filter(isRemotePrompt);
  if (filter === 'user') return thread.filter((e) => e.role === 'user' && !isRemotePrompt(e));
  return thread.filter((e) => e.role === filter);
}

/** 计划本体插进对话流（位置 = 提交那次工具调用的事件 id）：它不是某一轮的收尾
 *  总结、也永远不是用户说的，但正是这一轮要人拍板的东西，摆在尾巴上就错位了。 */
export function withPlan(entries: readonly ConvEntry[], plan: SessionPlan | null): ConvEntry[] {
  if (!plan || !plan.text.trim()) return [...entries];
  const entry: ConvEntry = {
    key: `p${plan.eventId}`,
    eventId: plan.eventId,
    role: 'assistant',
    at: plan.at,
    text: plan.text,
    plan: true,
  };
  // 插入锚按**时刻**（与 withPreQuestion 同一条时间线）：plan.eventId 是
  // ExitPlanMode 工具调用的事件 id，它不在对话条目里（对话只收开轮/闭轮），而
  // 旁白段（withNarration 先跑）没有 eventId——按 eventId 比较会跳过所有时刻
  // 更晚的旁白，计划被插到后来的消息下方（2026-11-27 用户实测）。
  const at = entries.findIndex((e) => Date.parse(e.at) > Date.parse(plan.at));
  return at < 0 ? [...entries, entry] : [...entries.slice(0, at), entry, ...entries.slice(at)];
}

/** 提问前说明插进对话流（位置 = 按时刻，与命令回显同一条时间线）：阻塞提问不发
 *  Stop，这段话没有自己的事件，只有转录时刻——摆在提问气泡（若有）之前才对味。 */
export function withPreQuestion(
  entries: readonly ConvEntry[],
  pre: { at: string; text: string } | null,
): ConvEntry[] {
  if (!pre || !pre.text.trim()) return [...entries];
  const entry: ConvEntry = {
    key: `q${pre.at}`,
    role: 'assistant',
    at: pre.at,
    text: pre.text,
    preQuestion: true,
  };
  const at = entries.findIndex((e) => e.at > pre.at);
  return at < 0 ? [...entries, entry] : [...entries.slice(0, at), entry, ...entries.slice(at)];
}

/** 作答回显插进对话流（位置 = 按时刻，与提问前说明同一条时间线）：作答不发 UPS、
 *  也没有 Stop 前自己的事件——不补这块，用户在面板里看不到自己答了什么（TUI 有
 *  「User answered …」回显）。正文 = 「问句 → 作答」，摆用户侧。 */
export function withAnswers(
  entries: readonly ConvEntry[],
  answers: ReadonlyArray<{ at: string; question: string; answer: string }> | null,
): ConvEntry[] {
  if (!answers?.length) return [...entries];
  const out = [...entries];
  let n = 0;
  for (const a of answers) {
    if (!a.answer.trim()) continue;
    const entry: ConvEntry = {
      key: `a${a.at}:${n++}`,
      role: 'user',
      at: a.at,
      text: `${a.question}\n→ ${a.answer}`,
      answer: true,
    };
    const idx = out.findIndex((e) => e.at > a.at);
    if (idx < 0) out.push(entry);
    else out.splice(idx, 0, entry);
  }
  return out;
}

/** 一枚内嵌 widget 的渲染绑定（server 派生；widget=null = 工具本无 App 界面，不摆）。 */
export interface WidgetAttach {
  callId: string;
  server: string;
  tool: string;
  widget: SessionWidgets['bindings'] extends infer B
    ? B extends ReadonlyArray<infer R>
      ? R extends { widget: infer W }
        ? W
        : never
      : never
    : never;
}

/**
 * widget 附着按时刻落轮（withCommands 同一条时间线）：MCP 工具调用发生在某一轮
 * 中途，挂到**该轮的收尾气泡**（时刻 ≤ 收尾时刻的最后一枚 assistant 条目）——
 * 调用轮还没有收尾（生成中）时暂挂它前面最近的一枚，收尾落地后随重并归位。
 */
export function withWidgets(
  entries: readonly ConvEntry[],
  widgets: SessionWidgets | null,
): ConvEntry[] {
  const bindings = widgets?.supported ? (widgets.bindings ?? []) : [];
  const usable = bindings.filter((b) => b.widget != null);
  if (usable.length === 0) return [...entries];
  const out = [...entries];
  for (const b of usable) {
    const callAt = widgets?.calls?.find((c) => c.callId === b.callId)?.at ?? null;
    // 落点 = 时刻晚于调用时刻的**第一枚 assistant 收尾气泡**（即所属轮的收尾）；
    // 找不到（调用轮还在跑）挂到流尾。
    const at = callAt
      ? out.findIndex((e) => e.role === 'assistant' && !e.narration && Date.parse(e.at) >= Date.parse(callAt))
      : -1;
    if (at < 0) continue; // 生成中：等收尾落地后的下一拍重并
    const target = out[at]!;
    const attach: WidgetAttach = { callId: b.callId, server: b.server, tool: b.tool, widget: b.widget };
    out[at] = { ...target, widgets: [...(target.widgets ?? []), attach] };
  }
  return out;
}

/** 旁白段的线形（镜像 harness 的 NarrationText）：SSE 帧、全量拉、缓存三路同形。 */
export interface NarrationSeg {
  /** 该条 assistant 消息的时刻（ISO UTC，转录 timestamp）；宿主没带 → null。 */
  at: string | null;
  text: string;
  /** 转录行标识（claude = 行 uuid）；宿主没带 → 缺省，按时刻兜底。 */
  uuid?: string;
  promptIndex?: number;
  turnIndex?: number;
  tokens?: { in: number; out: number };
}

/** 旁白段稳定键：uuid 优先；无 uuid（codex）按「时刻 + 归一文案」兜底——
 *  到达序数（n0/n1…）跨来路不稳定（SSE 先到拿 0、全量拉重拼拿 2），同一
 *  段两路各拿一个键就把去重打穿。时刻缺失 = null（插哪儿都是猜，不收）。 */
export function narrationKeyOf(seg: { at: string | null; text: string; uuid?: string }): string | null {
  if (!seg.at) return null;
  return seg.uuid ?? `n${seg.at}:${seg.text.replace(/\s+/g, ' ').trim()}`;
}

/**
 * 旁白段并进条目列（主对话的 entries 直接收纳旁白，不再走独立 state）：按时刻
 * 插入，**同刻的 user/compaction 算更晚**——转录 timestamp 与事件 createdAt
 * 同秒时伪严格，旁白插到同刻用户条目之后会把 user 夹进前后两段旁白中间；
 * 键相同（uuid / 兜底键）= 同一段，后到覆盖（全量拉的字段更全，保留旧条目上
 * 的 cachedAt 等本地记账）。
 */
export function insertNarrationSegs(
  entries: readonly ConvEntry[],
  segs: readonly NarrationSeg[],
): ConvEntry[] {
  const out = [...entries];
  for (const seg of segs) {
    const key = narrationKeyOf(seg);
    if (!key || !seg.text.trim()) continue;
    const at0 = seg.at!;
    const entry: ConvEntry = {
      key,
      role: 'assistant',
      at: at0,
      text: seg.text,
      narration: true,
      ...(seg.turnIndex !== undefined ? { turnIndex: seg.turnIndex } : {}),
      ...(seg.promptIndex !== undefined ? { promptIndex: seg.promptIndex } : {}),
      ...(seg.tokens ? { tokens: seg.tokens } : {}),
    };
    const i = out.findIndex((e) => e.key === key);
    if (i >= 0) {
      out[i] = { ...out[i]!, ...entry };
      continue;
    }
    const idx = out.findIndex((e) => e.at > at0 || (e.at === at0 && e.role !== 'assistant'));
    if (idx < 0) out.push(entry);
    else out.splice(idx, 0, entry);
  }
  return out;
}

/**
 * 全量对账：旁白账以最新全量集为准——append 永不删的话，转录被压缩重写/换
 * 文件后旧段成孤儿（daemon 全量解析是整份重来的，前端也整份对齐）。摘掉全部
 * 旧旁白条目再并新段，事件条目原样保留。
 */
export function reconcileNarrationSegs(
  entries: readonly ConvEntry[],
  segs: readonly NarrationSeg[],
): ConvEntry[] {
  return insertNarrationSegs(
    entries.filter((e) => e.narration !== true && e.narrated !== true),
    segs,
  );
}

/**
 * 最新一页续接（loadNewest 的对账合并）：事件条目按 eventId 裁——
 * `>= pageOldest` 的由 page 取代（页内是权威版），空档靠拉历史补；
 * **补采条目（旁白/命令回显，无 eventId）不比事件键**——`(eventId ?? 0)` 恒 0
 * 会把它们全体当成「最旧」搬到队首（2026-12-03 用户实测：新消息一落账，
 * 页中间的系统气泡集体消失）。按时刻归位：早于页首的留队首，页内的插回 page。
 */
export function mergeNewestPage(
  prev: readonly ConvEntry[],
  page: readonly ConvEntry[],
): ConvEntry[] {
  const pageOldest = page[0]?.eventId;
  if (prev.length === 0 || pageOldest === undefined) return [...page];
  const pageHeadAt = page[0]?.at;
  const kept: ConvEntry[] = [];
  const inbound: ConvEntry[] = [];
  for (const e of prev) {
    if (e.eventId !== undefined) {
      if (e.eventId < pageOldest) kept.push(e);
    } else if (pageHeadAt !== undefined && e.at >= pageHeadAt) {
      inbound.push(e);
    } else {
      kept.push(e);
    }
  }
  const merged: ConvEntry[] = [...kept, ...page];
  if (inbound.length > 0) {
    const inPage = new Set(page.map((e) => e.key));
    for (const e of inbound) {
      if (inPage.has(e.key)) continue; // page 已带权威版，不重插
      const idx = merged.findIndex((x) => x.at > e.at || (x.at === e.at && x.role !== 'assistant'));
      if (idx < 0) merged.push(e);
      else merged.splice(idx, 0, e);
    }
  }
  return merged;
}

/**
 * 旁白插进对话流（位置 = 按时刻）：hook 域只有 Stop.lam 一个文本载体，一轮里
 * 多次输出只有最后一句能进对话气泡——转录里的其余段落（写工具后又补的收尾、
 * 分段讲解）按时刻补进来。**与 close 气泡同文案的跳过**（Stop.lam 本来就在，
 * 补进来就是同一条显示两遍）；时刻取不到的旁白不摆（插哪儿都是猜）。
 *
 * 轮归属两路：带 `turnIndex` 的段（claude 转录 turnPosition 透传）按显式轮次
 * 分组——同轮连续旁白段折过程输出、**最后一段恒为回答气泡**（猜测升格的错判
 * 根源就是「轮尾 = 紧跟 user」这条不可靠信号）；缺轮次的段（codex / 旧帧）才
 * 走「无 Stop 收尾的轮升格末段」的猜测降级路径。
 */
/**
 * 旁白插进对话流（ShareView 只读面用）：= 并段 + 升格派生一次做完。主对话
 * （use-conv-thread）不走它——entries 直接收纳旁白段，升格在那边按 memo 派生。
 */
export function withNarration(
  entries: readonly ConvEntry[],
  narration: ReadonlyArray<NarrationSeg> | null,
): ConvEntry[] {
  if (!narration?.length) return [...entries];
  return promoteNarration(insertNarrationSegs(entries, narration));
}

/**
 * 升格派生（纯函数，不写回数据层）：旁白段在渲染前按轮归属升出「回答气泡」。
 * 两路：
 * - 显式轮次：同 (promptIndex, turnIndex) 的**相邻**旁白段（任何非旁白条目断 run
 *   ——与 stackUnitsOf 的相邻性分组同判据），末段升格为回答气泡。全表分组会把
 *   被用户气泡隔开的两段错连成同轮，升格落错位。
 * - 降级路径（缺轮次的段）：无 Stop 收尾的轮（被打断 / 连续追问顶掉）——转录里
 *   这串旁白的最后一段是事实上的收尾回复，后面紧跟下一条用户提问、中间没有闭轮
 *   事件。升格为普通气泡；有 Stop 的轮被闭轮气泡挡住不升。
 */
export function promoteNarration(entries: readonly ConvEntry[]): ConvEntry[] {
  const out = [...entries];
  // 显式轮次
  let i = 0;
  while (i < out.length) {
    const e = out[i]!;
    if (e.role !== 'assistant' || e.narration !== true || e.turnIndex === undefined) {
      i += 1;
      continue;
    }
    let j = i;
    while (
      j + 1 < out.length &&
      out[j + 1]!.role === 'assistant' &&
      out[j + 1]!.narration === true &&
      out[j + 1]!.turnIndex === e.turnIndex &&
      out[j + 1]!.promptIndex === e.promptIndex
    )
      j += 1;
    const last = out[j]!;
    const { narration: _drop, turnIndex: _t, promptIndex: _p, ...promoted } = last;
    promoted.narrated = true;
    promoted.tokens = last.tokens;
    out[j] = promoted;
    i = j + 1;
  }
  // 降级路径
  for (let i = 0; i < out.length; i += 1) {
    if (out[i]!.role !== 'assistant' || out[i]!.narration !== true || out[i]!.turnIndex !== undefined)
      continue;
    let j = i;
    while (
      j + 1 < out.length &&
      out[j + 1]!.role === 'assistant' &&
      out[j + 1]!.narration === true &&
      out[j + 1]!.turnIndex === undefined
    )
      j += 1;
    const next = out[j + 1];
    if (next && (next.role === 'user' || next.role === 'compaction')) {
      const { narration: _drop, ...promoted } = out[j]!;
      out[j] = promoted;
    }
    i = j;
  }
  return dedupeNarrationClose(out);
}

/** 与收尾气泡同文案的旁白/升格段**按条对账**（派生层持续判据）：insert 侧的同文
 *  案跳过（insertNarrationSegs 的 closeTexts）只在旁白段插入那一刻对比——旁白帧
 *  先到、Stop 事件后落时检查放行，重复气泡一直挂到刷新（2026-12-07 用户实测）。
 *  这里每次派生都对账：每枚收尾气泡只认领它**前面最近的一枚**同文案旁白（那才是
 *  同一条消息的转录行）；更早的同文案旁白是模型真说了两遍，如实保留；旁白时刻
 *  晚于收尾的不认领（那是下一轮的同文案消息，等它自己的 Stop）。幸存者恒为事件
 *  气泡（有 eventId，翻页游标锚）；升格段带的 tokens 并过去（usage 读数不丢）。 */
function dedupeNarrationClose(entries: ConvEntry[]): ConvEntry[] {
  const out = [...entries];
  let changed = false;
  // 认领过的旁白摘除后下标移位，外层改顺序 + 认领计数同步：每枚收尾气泡只在
  // 认领方向上前进一枚（i -= claimed），否则同一枚收尾把更早的同文案旁白也摘掉。
  let i = out.length - 1;
  while (i >= 0) {
    const close = out[i]!;
    if (close.role !== 'assistant' || close.narration === true || close.narrated === true || close.preQuestion === true) {
      i -= 1;
      continue;
    }
    const key = close.text.replace(/\s+/g, ' ').trim();
    // 向前找最近一枚同文案旁白（不限 narrated/narration——升格两态都是转录段）
    let claimed = 0;
    for (let j = i - 1; j >= 0; j--) {
      const e = out[j]!;
      if (e.role !== 'assistant' || (e.narration !== true && e.narrated !== true)) continue;
      if (e.text.replace(/\s+/g, ' ').trim() !== key) continue;
      if (e.tokens && close.tokens === undefined) out[i] = { ...close, tokens: e.tokens };
      out.splice(j, 1);
      changed = true;
      claimed = 1;
      break;
    }
    i -= 1 + claimed;
  }
  return changed ? out : entries;
}

/**
 * 回退标记：宿主 rewind（Esc Esc / `/rewind`）把对话退回历史某处后，被退掉的
 * 那段气泡置灰保留展示。区间语义 = `[boundaryAt, at)`：boundaryAt 是**第一条
 * 被退掉的 prompt**（含），at 是回退后第一条新 prompt（不含）——两者都由 harness
 * 从转录的轮次计数给出（claude 的 `turnPosition.promptIndex` 严格下降）。
 * 多次回退各管各的段，取并集。
 */
export function withRewinds(
  entries: readonly ConvEntry[],
  rewinds: ReadonlyArray<{ at: string; boundaryAt: string | null }> | null,
): ConvEntry[] {
  if (!rewinds?.length) return [...entries];
  const ranges = rewinds
    .map((r) => ({ from: r.boundaryAt === null ? -Infinity : Date.parse(r.boundaryAt), to: Date.parse(r.at) }))
    .filter((r) => Number.isFinite(r.to) && (r.from === -Infinity || Number.isFinite(r.from)));
  if (ranges.length === 0) return [...entries];
  return entries.map((e) => {
    const at = Date.parse(e.at);
    if (!Number.isFinite(at)) return e;
    if (ranges.some((r) => at >= r.from && at < r.to)) return { ...e, rewound: true };
    return e;
  });
}
