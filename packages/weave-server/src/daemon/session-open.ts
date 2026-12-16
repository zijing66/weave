import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isHarness, type Harness } from '@weavecode/core';
import { CLAUDE_ASSETS, type ResumeCommandSpec } from '@weavecode/harness';
import type { WeaveServerDeps } from './server.js';
import { readDaemonSettings, type TerminalSettings } from './settings.js';
import { applyProcessInject, withProcessInjectEnv } from './process-inject.js';
import { defaultProjectOpener, terminalBackendFor } from './opener.js';
import { hideWindowOf, scheduleHideWindow, type ProjectStorage } from './routes/projects.js';
import { combinedInstancesOf, combinedLivenessOf } from './liveness.js';
import { messagingSurfaceFor } from '../surfaces.js';

/**
 * 引导注入的三拍时序（实测 codex TUI 冷启动 2-6s 波动，注入早了整段被吃）：
 * T1 贴文本+提交、T2 补一记 CR（T1 的 CR 被吃时兜底提交框里现成的文本）、
 * T3 整段重来（T1 全被吃时兜底）。已提交的场景里 T2 是空输入框上的回车、
 * T3 是对已命名线程的同名再改（幂等），都无害。
 */
const BOOTSTRAP_INJECT_DELAY_MS = 8_000;
const BOOTSTRAP_FOLLOWUP_CR_MS = 11_000;
const BOOTSTRAP_RETRY_MS = 14_000;

/**
 * 转录状态的判定（列表与打开门禁共用）：探测只答「那文件里有没有内容」，而没内容
 * 有两种成因：①刚建的会话宿主先建空文件（或缺席），首条消息写进去才有内容；②曾经
 * 写过又被清理/删掉。只有 ② 接不回来。判据 = 这个会话确实跑过（有 prompt 或收尾
 * 事件）——没跑过的会话没有可失去的转录，判不动（null），免得刚建出来就挂「转录已
 * 丢失」。false 因此只有一种含义：真丢了。
 */
export function transcriptState(present: boolean | null, hasRun: boolean | undefined): boolean | null {
  if (present !== false) return present;
  return hasRun === true ? false : null;
}

export type SessionOpenDeps = Pick<
  WeaveServerDeps,
  | 'hookSessions'
  | 'hookEvents'
  | 'projects'
  | 'harnesses'
  | 'sessionProbe'
  | 'opener'
  | 'terminalRefresher'
  | 'messageDeliverer'
  | 'runtimeSupervisor'
  | 'agentInstances'
>;

export type SessionOpenResult =
  | {
      ok: true;
      sessionId: string;
      command: string;
      cwd: string;
      target?: string;
      /** headless 宿主（Web 终端 preset）起的实例 id；外部窗口形态没有。 */
      instanceId?: string;
    }
  | { ok: false; status: 400 | 404 | 409 | 501 | 503; error: string };

/**
 * headless 臂的唯一执行核（web 预设 / 显式 executionMode 共用）：Runtime Host
 * 持 PTY、不开外部终端窗。new-session 路由（sessionId 未定）与 resume 路由
 * （已知）都走它——spawn 形状只有这一份，宿主形态判据归 terminalBackendFor。
 * `headless` env 标记只有 harness 会话带（web 终端的裸 shell 实例不带）。
 */
export async function spawnHeadlessInstance(
  deps: SessionOpenDeps,
  meta: { projectId: number; harness: string },
  payload: {
    command: string;
    args: string[];
    cwd: string;
    instanceId?: string;
    /** 已知 sessionId（resume 路径）：`/tui fullscreen` 引导按会话去重。 */
    sessionId?: string;
    /** 已知 sessionId（resume / precreate 预建）：建行即绑，先绑再推快照——
     *  resume 的会话已有真卡片，绑定落在 onStatusChange 推帧之后会让前端拿到
     *  未绑行出占位卡（且 bindSession 不触发推帧，占位卡悬到下一拍才有机会退场）。 */
    harnessSessionId?: string | null;
    headlessEnv?: boolean;
    /** 能力面 launchEnv()：spawn 时现算的宿主必需 env（agy 网关键兜底）。 */
    launchEnv?: Record<string, string>;
    /** 能力面 resolveBin()：bin 的绝对路径（daemon PATH 冻结，后装宿主裸名解析不到）。 */
    resolvedCommand?: string;
    /** runtimeSupervisor 缺席的错误码：resume 链历史口径 503，new-session 501。 */
    missingSupervisorStatus?: 501 | 503;
    /** launch 条目回指（launch 域实例带，落 agent_instances.launch_entry_id）。 */
    launchEntryId?: string;
    /** launch 域资源限制（透传给 Host spawn 点 attach；平台可用性裁决在 Host）。 */
    sandbox?: { tier: 'light' | 'strict'; memoryBytes?: number; cpuRate?: number };
  },
): Promise<{ ok: true; instanceId: string } | { ok: false; status: 501 | 503; error: string }> {
  if (!deps.runtimeSupervisor) {
    return {
      ok: false,
      status: payload.missingSupervisorStatus ?? 501,
      error: 'Runtime host is not available (daemon too old or disabled)',
    };
  }
  const instanceId = payload.instanceId ?? `wvi-${randomUUID().slice(0, 12)}`;
  // claude TUI 默认渲染模式整视口重绘且帧写进主缓冲——Web 终端里光标乱跳、
  // scrollback 堆重复帧（上游 claude-code#37076/#61106）。NO_FLICKER=1 让宿主
  // 发 DEC 2026 同步块（xterm 6 原子提交，中间态不再画出）；fullscreen 引导
  // 切备用屏渲染器（官方 flicker-free），重复帧整根消失。注入只对 claude。
  // ALT_SCREEN_FULL_REPAINT：fullscreen 走增量差分帧，ConPTY 一拍吃坏其中一段
  // 就永久留残字（用户实测：左缘残留 `d:hi` 一类上帧片段）；全量重绘每帧重写
  // 整屏，差分失配不再累积。上游对 Windows 后台会话本来就默认开这一档。
  // DISABLE_VIRTUAL_SCROLL：fullscreen 的虚拟滚动只保留视口附近的行，滚远/
  // 滚快时被虚拟化丢弃的行再现为空白（web 终端「滚上去的消息丢了」的宿主侧
  // 真因——滚轮事件本身经 SGR 鼠标上报正常送达）；关掉虚拟化让 transcript
  // 全量渲染，方向键/滚轮能滚到任意久远的历史。与全量重绘配套（每帧整屏，
  // 帧体积不再随视口附近内容多少波动）。
  const isClaude = meta.harness === 'claude';
  if (isClaude) await ensureClaudeTuiFullscreen();
  const command = payload.resolvedCommand ?? payload.command;
  const env = withProcessInjectEnv({
    ...process.env,
    ...(payload.launchEnv ?? {}),
    WEAVE_INSTANCE_ID: instanceId,
    ...(payload.headlessEnv === false ? {} : { WEAVE_RUNTIME_HEADLESS: '1' }),
    ...(isClaude
      ? {
          CLAUDE_CODE_NO_FLICKER: '1',
          CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT: '1',
          CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL: '1',
        }
      : {}),
  });
  const injected = applyProcessInject(command, payload.args, env);
  try {
    await deps.runtimeSupervisor.spawnInstance(
      {
        instanceId,
        command,
        args: injected.args,
        cwd: payload.cwd,
        cols: 100,
        rows: 30,
        env: injected.env,
      },
      meta,
      {
        harnessSessionId: payload.harnessSessionId ?? payload.sessionId ?? null,
        launchEntryId: payload.launchEntryId,
        sandbox: payload.sandbox,
      },
    );
    return { ok: true, instanceId };
  } catch (e) {
    return { ok: false, status: 503, error: `Runtime host spawn failed: ${e instanceof Error ? e.message : e}` };
  }
}

/** resume 的 sessionId 已知：起点直接落 pane 定位，不走 pending 队列。
 *  只为 paneEnvSource='launch' 的 harness 生效（'hook' 的 env 精确且自愈，
 *  起点只会引入过期源）。 */
function noteLaunchOrigin(
  deps: SessionOpenDeps,
  harness: Harness,
  sessionId: string,
  origin: { env: Record<string, string> } | null,
): void {
  if (!origin || messagingSurfaceFor(harness).paneEnvSource !== 'launch') return;
  deps.messageDeliverer?.notePaneEnv(sessionId, origin.env);
}

/**
 * 落子后的可见性兜底（全局设置 `terminalFocus.focusOnOpen`，默认开）：目标项目
 * 的窗若处于隐藏态（此前被弹层藏过），调起会话把它拉回可见——「从 weave 调起
 * 必然看得见」。项目 hideWindow 开着时**例外**（那个项目的意愿就是藏，open 路由
 * 的自动隐藏在延迟一拍之后跑，这里提前 show 会跟它打架）。fire-and-forget、
 * 失败静默：这是体验兜底，不值得为它报错。
 */
function restoreVisibilityIfHidden(
  _projectId: number | undefined,
  cwd: string,
  terminal: TerminalSettings,
): void {
  void (async () => {
    try {
      const focus = (await readDaemonSettings()).terminalFocus?.focusOnOpen;
      if (focus === false) return;
      const backend = terminalBackendFor(terminal);
      if (!backend.enumerable) return;
      const targets = await backend.listTargets(cwd);
      const target = targets[0];
      if (!target) return;
      const vis = await backend.targetVisibility(cwd, target.id);
      if (vis !== 'hidden') return;
      await backend.setTargetVisibility(cwd, target.id, 'show');
    } catch {
      // 藏不回来的场景照旧（窗已关 / preset 不支持 / 枚举失败）：静默
    }
  })();
}

/**
 * 引导注入（`resume.bootstrapText`，懒建档宿主的会话行加速）：spawn 成功后延时把
 * 引导文本贴进起点 pane 并提交——codex 的 `/rename` 是零模型调用的本地命令，注入
 * 即建 rollout，会话行即刻进列表（起点候选也在同一拍被认领，分组同时点亮）。
 * fire-and-forget：不阻塞响应、失败静默（注入只是加速，宿主自己的建档节奏照常兜底）。
 */
export function scheduleBootstrapInjection(
  deps: Pick<WeaveServerDeps, 'terminal'>,
  origin: { env: Record<string, string> },
  text: string,
): void {
  const terminal = deps.terminal;
  if (!terminal) return;
  void (async () => {
    // 先睡再定位：spawn 回执到手时 pane 往往还没进 mux 枚举（实测立即 locatePane
    // 恒 null），T1 的延时正好覆盖这段注册延迟。
    await new Promise((r) => setTimeout(r, BOOTSTRAP_INJECT_DELAY_MS));
    const paneId = (await terminal.locatePane?.(origin.env).catch(() => null)) ?? null;
    if (!paneId) return;
    const inject = async (): Promise<void> => {
      try {
        await terminal.sendText(paneId, text);
      } catch {
        return; // pane 已没了（用户秒关）：后续拍全放弃
      }
    };
    await inject();
    setTimeout(() => void terminal.sendKeys(paneId, '\r').catch(() => {}), BOOTSTRAP_FOLLOWUP_CR_MS - BOOTSTRAP_INJECT_DELAY_MS);
    setTimeout(() => void inject(), BOOTSTRAP_RETRY_MS - BOOTSTRAP_INJECT_DELAY_MS);
  })();
}

/**
 * 在默认终端打开会话（spawn 独立终端跑 harness 交互式 resume，如 `claude --resume <id>`）。
 * 路由与编排引擎的「目标会话没开就拉起来」共用这一份：判据、能力面取法与错误码只有一处。
 * `opts.cwd` 覆盖落点（缺省 = 项目根）：B5 worktree 会话的重开必须原地——转录按
 * 引发它的 cwd 落 slug，换目录 resume 认不到那份转录。
 */
type ResumeTarget = {
  harness: Harness;
  spec: ResumeCommandSpec;
  projectId: number;
  cwd: string;
  args: string[];
};

type ResumeGate =
  | { ok: true; target: ResumeTarget }
  | { ok: false; status: 400 | 404 | 409 | 501 | 503; error: string };

/**
 * 防双开闸（唯一实现）：该会话已有活实例时按 **pid 时间序** 裁决——新起的实例
 * 挤掉先起的（instances 清单升序、最老在前）。挤掉通道只有 web PTY
 * （agent_instances 有账、daemon 经 supervisor 杀）；旧实例若在外部终端
 * （daemon 杀不了），web 侧让位 409 请用户先关，绝不去 kill 别人家的进程。
 * 无 pid 账的宿主（codex 的 liveness 只有锁探针、无 instances）以 web 实例账
 * 顶上——同样的挤掉语义，只是「旧实例」的可见范围只剩 daemon 自己 spawn 的。
 */
export type DuplicateVerdict =
  | { ok: true; displacedIds: string[] }
  | { ok: false; status: 409; error: string };

export function duplicateInstanceVerdict(
  pids: readonly number[],
  webInstanceIds: readonly string[],
): DuplicateVerdict {
  // pid 账没有活实例时，web 实例账独挑（codex：binding 即时化后唯一可判的旧
  // 实例面）——挤掉语义不变。外部终端里的 codex 依旧不可见（判不动就不拦，
  // 与「绝无误判死」同纪律）。
  if (pids.length === 0 && webInstanceIds.length > 0) {
    return { ok: true, displacedIds: [...webInstanceIds] };
  }
  if (pids.length === 0) return { ok: true, displacedIds: [] };
  // 旧实例一个都杀不了（全在外部终端 / 账过期）：新开只能让位。
  if (webInstanceIds.length === 0) {
    return {
      ok: false,
      status: 409,
      error: `Session is already running in an external terminal (pid ${pids.join(', ')}) — close that terminal before opening another`,
    };
  }
  // 时间序里最老的先让位：有 web 账就挤掉全部 web 实例（它们同为旧实例，
  // 新实例无论宿主形态都要独占这份转录）。
  return { ok: true, displacedIds: [...webInstanceIds] };
}

/**
 * 反向挤掉判据（唯一实现）：外部终端拿着 `--resume` 自己起来了（宿主注册表
 * 里有它的 pid，不经 daemon 的开门闸），此刻该会话若还有 daemon 名下的 web
 * PTY 实例，就该由 web 让位——后到的赢。pid 清单按起进程时刻升序（先来在前），
 * 故只看最新那个：是外部的话 web 全让位；最新是 web 自己（外部更老、daemon
 * 杀不了）就不动手。
 *
 * **「自己」只认 `ownPids`**（hook env 旁路上报的 CLAUDE_PID，与注册表同源）：
 * 实例的 osPid 是 PTY 子进程（claude 启动器），永远不等于注册表里的 claude
 * 进程 pid——拿它比对等于把自己当外人，一旦出现第二个活 pid 就误杀活实例。
 * `ownPids` 空 = 认不出自己，一律不下手，绝不误杀。
 */
export function displacedWebInstances(
  livePids: readonly number[],
  webRows: ReadonlyArray<{ id: string }>,
  ownPids: readonly number[] = [],
): string[] {
  if (webRows.length === 0 || livePids.length < 2) return [];
  if (ownPids.length === 0) return [];
  if (ownPids.includes(livePids[livePids.length - 1]!)) return [];
  return webRows.map((r) => r.id);
}

/** 反向挤掉的后台一拍（boot 装配 15s 定时器；判据全在 displacedWebInstances）。 */
export function sweepDisplacedWebInstances(
  deps: Pick<SessionOpenDeps, 'agentInstances' | 'runtimeSupervisor' | 'messageDeliverer'>,
): void {
  if (!deps.agentInstances || !deps.runtimeSupervisor) return;
  for (const [sessionId, pids] of combinedInstancesOf()) {
    // displacedWebInstances 首条判据就要求 livePids.length >= 2：单实例会话
    // 无动作，先守卫再查库，省掉每会话两次查询。
    if (pids.length < 2) continue;
    const rows = deps.agentInstances.liveBySession(sessionId);
    const own = deps.messageDeliverer?.claudePidsOfSession(sessionId, rows.map((r) => r.id)) ?? [];
    for (const id of displacedWebInstances(pids, rows, own)) {
      void deps.runtimeSupervisor.killInstance(id).catch(() => {});
    }
  }
}

/**
 * claude 的 TUI 渲染模式直接落用户级 settings.json（`tui: "fullscreen"`，
 * scope=any、跨会话持久）：spawn 前确保键就位，冷启动即带 fullscreen 渲染器，
 * 不再走 stdin 引导（`/tui fullscreen` 每实例重发曾堆满对话气泡——用户裁决
 * 「全局生效不需要额外发，直接改配置」）。只补缺：键已是 fullscreen 不动；
 * 用户显式设了 default/其它值也尊重，不抢。失败静默（最坏退回旧行为）。
 */
async function ensureClaudeTuiFullscreen(): Promise<void> {
  try {
    const file = CLAUDE_ASSETS.userConfigFile(homedir());
    let settings: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        settings = parsed as Record<string, unknown>;
      }
    } catch {
      /* 缺失/损坏：从空档起写 */
    }
    if (settings.tui === 'fullscreen') return;
    settings.tui = 'fullscreen';
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  } catch {
    /* 写不进就算了：渲染模式回退宿主自选 */
  }
}

/** 交互式 resume 的门禁（外部终端开窗与 Web 终端 headless 恢复共用这一份判据）。 */
async function resolveResume(
  deps: SessionOpenDeps,
  sessionId: string,
  cwd?: string,
): Promise<ResumeGate> {
  if (!deps.hookSessions) return { ok: false, status: 503, error: 'Hooks subsystem unavailable' };
  const session = deps.hookSessions.getBySessionId(sessionId);
  if (!session) return { ok: false, status: 404, error: 'Session not found' };
  if (!deps.hookEvents) return { ok: false, status: 503, error: 'Hook ingestion unavailable' };
  // harness 归属 = 最新事件 source（与 sessions 列表的计算字段同口径）
  const latest = deps.hookEvents.listBySession(sessionId, 1);
  const src = latest[latest.length - 1]?.source;
  if (!isHarness(src)) {
    return { ok: false, status: 400, error: 'Session has no hook events to determine its harness' };
  }
  // 交互式 resume 形态来自 harness 能力槽（server 不写 harness 命令硬编码）
  const spec = deps.harnesses?.get(src)?.resume;
  if (!spec?.supported || !spec.openArgs) {
    return { ok: false, status: 501, error: `Harness "${src}" does not support interactive resume` };
  }
  if (!session.projectId) return { ok: false, status: 400, error: 'Session is not bound to a project' };
  const instances = combinedInstancesOf().get(sessionId) ?? [];
  // 挤掉语义（pid 时间序）：新起的实例挤掉先起的。挤掉通道 = web PTY 账
  // （supervisor 可杀）；旧实例全在外部终端时杀不了 → 409 请用户先关。
  const webInstanceIds = (deps.agentInstances?.liveBySession(sessionId) ?? [])
    .filter((r) => r.status === 'running' || r.status === 'starting')
    .map((r) => r.id);
  const duplicate = duplicateInstanceVerdict(instances, webInstanceIds);
  if (!duplicate.ok) return duplicate;
  if (duplicate.displacedIds.length > 0 && deps.runtimeSupervisor) {
    for (const id of duplicate.displacedIds) {
      await deps.runtimeSupervisor.killInstance(id).catch(() => {});
    }
  }
  const project = deps.projects?.getById(session.projectId);
  if (!project) return { ok: false, status: 404, error: 'Project not found' };
  // 转录没了就别 spawn：--resume 认的是那份文件，开出去只会在 pane 里报
  // 「No conversation found」。判不动（null）照旧放行，不猜。
  const transcriptPresent = deps.sessionProbe?.transcriptPresent(sessionId) ?? null;
  if (transcriptState(transcriptPresent, deps.hookSessions.hasRunOf(sessionId)) === false) {
    return { ok: false, status: 409, error: 'Session transcript is missing — nothing to resume' };
  }
  try {
    const info = await stat(project.path);
    if (!info.isDirectory()) throw new Error(`Not a directory: ${project.path}`);
  } catch (e) {
    return { ok: false, status: 400, error: e instanceof Error ? e.message : 'Open failed' };
  }
  const openFlags = spec.openFlags ? await spec.openFlags() : [];
  return {
    ok: true,
    target: {
      harness: src,
      spec,
      projectId: session.projectId,
      cwd: cwd ?? project.path,
      args: [...(spec.launchArgs ?? []), ...openFlags, ...spec.openArgs(sessionId)],
    },
  };
}

/**
 * 开会话的唯一入口：宿主形态由终端后端自己答（`window` = 外部终端窗口、
 * `headless` = Runtime Host 里的 PTY），调用方与前端只有一个按钮、一条路由。
 */
export async function openSessionTerminal(
  deps: SessionOpenDeps,
  sessionId: string,
  target?: string,
  opts?: { cwd?: string },
): Promise<SessionOpenResult> {
  const resolved = await resolveResume(deps, sessionId, opts?.cwd);
  if (!resolved.ok) return resolved;
  const { harness: src, spec, projectId, cwd: runCwd, args } = resolved.target;
  const argv = [spec.bin, ...args];
  const opener = deps.opener ?? defaultProjectOpener;
  try {
    const settings = await readDaemonSettings();
    if (terminalBackendFor(settings.terminal).hostsSessions === 'headless') {
      const spawned = await spawnHeadlessInstance(deps, { projectId, harness: src }, {
        command: spec.bin,
        args,
        cwd: runCwd,
        sessionId,
        // 起手绑定：resume 的 sessionId 已知（宿主会话 id）——spawn 建行即绑、
        // 先绑再推快照，不等懒触发的首个 hook 事件（恢复场景的占位双卡窗口归零；
        // 后续 TUI 内 /resume 换会话仍由 inbox handoff 的 force 分支管）。
        harnessSessionId: sessionId,
        launchEnv: spec.launchEnv ? await spec.launchEnv() : undefined,
        resolvedCommand: spec.resolveBin?.() ?? undefined,
        missingSupervisorStatus: 503,
      });
      if (!spawned.ok) return spawned;
      return { ok: true, sessionId, command: argv.join(' '), cwd: runCwd, instanceId: spawned.instanceId };
    }
    if (target) {
      // 定点附加的能力归后端：能反查目标的 preset 才有定点通道（wezterm mux /
      // Terminal.app osascript / wt 进程表），其余明确拒绝而非静默忽略——调用方不列白名单。
      if (!terminalBackendFor(settings.terminal).enumerable) {
        throw new Error(
          `Terminal preset "${settings.terminal.preset}" cannot attach to a chosen pane — pick wezterm, wt or Terminal.app in settings`,
        );
      }
      const runAt = opener.runInTerminalAt;
      if (!runAt) throw new Error('Targeted attach is unavailable');
      const origin = await runAt(runCwd, argv, target, settings.terminal);
      noteLaunchOrigin(deps, src, sessionId, origin);
    } else {
      const origin = await opener.runInTerminal(runCwd, argv, settings.terminal);
      noteLaunchOrigin(deps, src, sessionId, origin);
    }
    // 可见性兜底：hideWindow 判据（未设置 = 默认藏，唯一出处 hideWindowOf）命中
    // 就别跟自动隐藏打架（延迟一拍后它自己藏）。
    const hideWindow = hideWindowOf(
      (deps.projects.getMeta(projectId) as { storage?: ProjectStorage } | null)?.storage,
    );
    if (hideWindow) {
      // hideWindow 的隐藏动作这里也要做（之前只在 /open 与 new-session 路由有，
      // ensureOpen 拉起的窗口从不藏——设置无效的成因），不做 show 兜底。
      scheduleHideWindow(deps as unknown as WeaveServerDeps, projectId, runCwd);
    } else {
      restoreVisibilityIfHidden(projectId, runCwd, settings.terminal);
    }
    // 角标对账：新 pane 的 cwd 上报有一拍延迟（立即探看不到增量），600ms 后补一枪。
    setTimeout(() => void deps.terminalRefresher?.refreshNow(), 600);
    return {
      ok: true,
      sessionId,
      command: argv.join(' '),
      cwd: runCwd,
      ...(target ? { target } : {}),
    };
  } catch (e) {
    return { ok: false, status: 400, error: e instanceof Error ? e.message : 'Open failed' };
  }
}

/** ensureOpen 的返回（与编排引擎 `deps.ensureOpen` 的形状逐字一致，两边共用一份）。 */
export type EnsureOpenResult =
  | { ok: true; ack?: 'session-start' | 'registry' }
  | { ok: false; error: string };

/**
 * 「判死会话先拉起再投递」的共享工厂：`openSessionTerminal` spawn + 等「真进了
 * 会话」（SessionStart 事件 id 超过拉起前基线；注册表出现 pid 只算弱信号）。
 * 编排引擎的「目标会话没开就拉起来」用这一份——判据、预算、错误口径只有一处。
 * **单飞**：同一会话被并发投递时只拉起一次（后到的搭同一班车的结果）；`opts.cwd`
 * 不同则各飞各的（B5 冲突修补在 worktree 原地重开）。
 */
export function createEnsureOpen(
  deps: SessionOpenDeps & { livenessOf?: () => Map<string, boolean> },
): (sessionId: string, opts?: { cwd?: string }) => Promise<EnsureOpenResult> {
  const opening = new Map<string, Promise<EnsureOpenResult>>();
  const ensure = async (sessionId: string, opts?: { cwd?: string }): Promise<EnsureOpenResult> => {
    if (!deps.hookEvents) return { ok: false, error: 'Hook ingestion unavailable' };
    // 回执基线：拉起前该会话的最新事件 id。`--resume` 起来的宿主会补一笔
    // SessionStart——那才是「真进了会话」；注册表出现 pid 只说明进程起来了。
    const baseline = deps.hookEvents.listBySession(sessionId, 1).at(-1)?.id ?? 0;
    const opened = await openSessionTerminal(deps, sessionId, undefined, opts);
    if (!opened.ok) return { ok: false, error: opened.error };
    let alive = false;
    for (let i = 0; i < 60; i++) {
      // 15s 预算：冷启动 + 宿主落 SessionStart 的实测富余
      const recent = deps.hookEvents.listBySession(sessionId, 20);
      if (recent.some((e) => e.id > baseline && e.eventType === 'SessionStart')) {
        return { ok: true, ack: 'session-start' };
      }
      if ((deps.livenessOf?.() ?? combinedLivenessOf()).get(sessionId) === true) alive = true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return alive ? { ok: true, ack: 'registry' } : { ok: false, error: 'session did not report ready within 15s' };
  };
  return (sessionId, opts) => {
    const key = opts?.cwd ? `${sessionId}\u0000${opts.cwd}` : sessionId;
    const existing = opening.get(key);
    if (existing) return existing;
    const task = ensure(sessionId, opts).finally(() => opening.delete(key));
    opening.set(key, task);
    return task;
  };
}
