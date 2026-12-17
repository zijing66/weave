import { basename } from 'node:path';
import { TERMINAL_LOCATOR_ENV } from '@weavecode/core';
import type { LaunchOrigin } from '../opener.js';
import { joinCmd } from './shared.js';
import {
  weztermCli,
  weztermGuiPidOf,
  weztermLiveMuxes,
  weztermLiveMuxesCached,
  weztermStepError,
  SLOW_ACTION_TIMEOUT_MS,
  probeGate,
  type WeztermMux,
} from './wezterm-probe.js';
import { winListOwnedHwnds, winMaximizeByHwnd, winMaximizeTerminalWindow } from './win-raise.js';
import {
  attachTargetsFromMuxes,
  normalizeDirKey,
  parseWeztermPanes,
  planWeztermNewWindow,
  planWeztermReuse,
  type AttachTarget,
  type WeztermSplitTarget,
} from './wezterm-panes.js';
import { noteSpawnedPane, noteSplitPane, ownedHwndSnapshot } from './wezterm-hwnd-ledger.js';

export {
  parseWeztermPanes,
  normalizeDirKey,
  countWindowsByDir,
  MAX_PANES_PER_SCREEN,
  planWeztermGrid,
  planWeztermReuse,
  planWeztermNewWindow,
  weztermMuxKey,
  weztermPaneFromEnv,
  sessionScreensFromEnvs,
  parseAttachTargetId,
  attachTargetsFromMuxes,
  type WeztermPaneInfo,
  type WeztermDirection,
  type WeztermSplitTarget,
  type WeztermMuxPane,
  type AttachTarget,
  type SessionTerminal,
} from './wezterm-panes.js';
export { hideSpawnedWeztermWindow } from './wezterm-hwnd-ledger.js';

/**
 * 目标列表：默认吃 10s 探活缓存（30s 对账的可见性探测同用——每项目一枚实时
 * `cli list` 是整轮探测的延迟大头）；`realtime = true` 才实时枚举（用户手一划
 * 就可能关掉窗的弹窗路径）。
 */
export async function listAttachTargets(
  dir: string,
  platform: NodeJS.Platform = process.platform,
  includeForeign = false,
  realtime = false,
): Promise<AttachTarget[]> {
  const { muxes } = realtime
    ? await weztermLiveMuxes()
    : await weztermLiveMuxesCached();
  return attachTargetsFromMuxes(dir, muxes, platform, includeForeign);
}

/**
 * 开终端（不带命令）的 mux 通道：有活实例 → 最活跃那个开新窗口；一个都没有
 * → null（调用方回落 legacy `start` 起新 GUI）。某步失败一律 throw——跟着
 * `run` 的口径，不静默落到另起一个 GUI 进程。成功回新 pane id（新窗最大化
 * 的收尾要用）。
 */
export async function openInWezterm(dir: string): Promise<string | null> {
  const { muxes } = await weztermLiveMuxes();
  if (muxes.length === 0) return null;
  const chosen = muxes.reduce((a, b) => (b.idleMs < a.idleMs ? b : a));
  return weztermSpawnPane(chosen.socket, dir, null, chosen.workspace);
}

/**
 * wezterm run 主通道：同项目 → 分屏复用（复用目标长满 = 没有可复用落点）；
 * 否则 → 最活跃 mux 开新窗口；命令一律 send-text。**一个活 mux 都没有 → 返回
 * null**（调用方回落 legacy `start` 起新 GUI——那是另一套流程，不在这条里猜）。
 * 有 mux 之后的任何失败（某步 rc≠0 / 超时）一律 throw：错误经路由 400 转 toast，
 * 绝不静默落到假成功的 legacy start。成功带回落子的起点 pane（spawn 回执），
 * paneEnvSource='launch' 的 harness 据此定位会话。
 */
export async function runInWezterm(dir: string, argv: string[]): Promise<LaunchOrigin | null> {
  const platform = process.platform;
  const { muxes } = await weztermLiveMuxes();
  if (muxes.length === 0) return null;
  // 同项目分屏：任一 mux 里 cwd 对上就在那里切；多 mux 命中取更活跃的那个
  let chosen: WeztermMux | null = null;
  let split: WeztermSplitTarget | null = null;
  for (const mux of muxes) {
    const s = planWeztermReuse(dir, mux.panes, platform);
    if (s && (chosen === null || mux.idleMs < chosen.idleMs)) {
      chosen = mux;
      split = s;
    }
  }
  // 无命中 → 在最近活跃（idle 最小）的 mux 开新窗
  chosen ??= muxes.reduce((a, b) => (b.idleMs < a.idleMs ? b : a));
  try {
    return await weztermSpawnAndSend(chosen.socket, dir, argv, split, chosen.workspace);
  } catch (err) {
    // 半死实例（进程活着但 mux 答不上话，实测 cli 挂 120s+、GUI 日志刷
    // os error 10054）会吃满超时——落点决策是按「探活通过」选的，超时
    // 说明探活的结论已过期。换下一个健康实例重试一次（分屏换新窗），再失败
    // 才把真相抛给上层（投递路径报「自动打开失败」，前端可手动重发）。
    // **防双开**：超时 ≠ 失败（mux 迟滞时 spawn 实测 183s 才回执、窗口早落地），
    // 先在原实例确认窗没开成才换实例重试；开成了就补记账收尾。
    const others = muxes.filter((m) => m.socket !== chosen!.socket);
    if (others.length === 0) throw err;
    const landed = await spawnedPaneAfterTimeout(chosen.socket, dir, argv, platform);
    if (landed) return landed;
    const next = others.reduce((a, b) => (b.idleMs < a.idleMs ? b : a));
    probeGate.cooledDown(chosen.socket);
    return weztermSpawnAndSend(next.socket, dir, argv, null, next.workspace);
  }
}

/**
 * 超时后的落子确认：枚举原实例找 cwd 命中的 pane——spawn 已成功只是回执被
 * 超时截断的形态。命中即按该 pane 补收尾（send-text 投递命令 + 记账 + 起点
 * env），不重开第二扇窗；该 pane 已有命令在跑（老 pane）时 send-text 也无害——
 * 与正常投递同语义。枚举也失败 = 确认不了，返回 null 交上层重试（双开风险
 * 接受：失败场景多于双开）。
 */
async function spawnedPaneAfterTimeout(
  socket: string,
  dir: string,
  argv: string[],
  platform: NodeJS.Platform,
): Promise<LaunchOrigin | null> {
  try {
    const listed = await weztermCli(['cli', 'list', '--format', 'json'], socket);
    if (!listed?.ok) return null;
    const panes = parseWeztermPanes(listed.out);
    const key = normalizeDirKey(dir, process.platform);
    const hits = panes.filter((p) => p.cwd && normalizeDirKey(p.cwd, process.platform) === key);
    if (hits.length === 0) return null;
    const pane = hits[hits.length - 1]!;
    const paneId = String(pane.paneId);
    noteSpawnedPane(socket, paneId, dir, null);
    await renameWeztermTab(socket, paneId, dir, true);
    const sendArgs = ['cli', 'send-text', '--pane-id', paneId, '--no-paste', `${joinCmd(argv, platform)}\r`];
    const sent = await weztermCli(sendArgs, socket);
    if (!sent?.ok) throw new Error(weztermStepError(sendArgs, socket, sent));
    const [paneKey, socketKey] = TERMINAL_LOCATOR_ENV.wezterm;
    return { env: { [paneKey]: paneId, [socketKey]: socket } };
  } catch {
    return null;
  }
}

/**
 * spawn 落 pane（分屏 / 新窗）：runInWezterm、开终端、定点附加共用的前半步。
 * split = null → 开新窗口。返回新 pane id；任何一步失败一律 throw。
 */
export async function weztermSpawnPane(
  socket: string,
  dir: string,
  split: WeztermSplitTarget | null,
  workspace: string | null,
): Promise<string> {
  // win32 新窗场景：spawn 前先拍 HWND 快照——spawn 后新增的那个就是刚开的窗，
  // 差集唯一命中即锁定（自动隐藏按 HWND 直打的依据，见 hideSpawnedWeztermWindow）。
  const hwndBefore =
    !split && process.platform === 'win32'
      ? await ownedHwndSnapshot(socket)
      : null;
  const spawnArgs = split
    ? ['cli', 'split-pane', '--pane-id', String(split.paneId), `--${split.direction}`, '--cwd', dir]
    : planWeztermNewWindow(dir, workspace);
  // 新窗 spawn 单独放宽（30s）：mux IPC 迟滞实测可拖到分钟级、5s 超时照常成功
  //（窗口已落地只是回执晚到）——低频动作多等无害；list/send-text 维持 5s。
  const spawned = await weztermCli(spawnArgs, socket, split ? undefined : SLOW_ACTION_TIMEOUT_MS);
  if (!spawned?.ok) throw new Error(weztermStepError(spawnArgs, socket, spawned, SLOW_ACTION_TIMEOUT_MS));
  const paneId = spawned.out.trim();
  if (!/^\d+$/.test(paneId)) {
    throw new Error(`wezterm[${basename(socket)}] ${spawnArgs.join(' ')}: unexpected pane id "${paneId}"`);
  }
  noteSpawnedPane(socket, paneId, dir, hwndBefore);
  if (split) noteSplitPane(socket, paneId);
  return paneId;
}

/**
 * spawn + send-text 投递：runInWezterm 与定点附加共用的尾部。任何一步失败一律
 * throw（路由 400 → 前端报因）。成功回起点 pane 的定位 env（键形出 core 表，
 * paneEnvSource='launch' 的 harness 据此反查这块屏）。
 */
export async function weztermSpawnAndSend(
  socket: string,
  dir: string,
  argv: string[],
  split: WeztermSplitTarget | null,
  workspace: string | null,
  platform: NodeJS.Platform = process.platform,
): Promise<LaunchOrigin> {
  const paneId = await weztermSpawnPane(socket, dir, split, workspace);
  await renameWeztermTab(socket, paneId, dir, !split);
  const sendArgs = [
    'cli',
    'send-text',
    '--pane-id',
    paneId,
    '--no-paste',
    `${joinCmd(argv, platform)}\r`,
  ];
  const sent = await weztermCli(sendArgs, socket);
  if (!sent?.ok) throw new Error(weztermStepError(sendArgs, socket, sent));
  if (!split && platform === 'win32') await maximizeWeztermWindow(socket, paneId);
  const [paneKey, socketKey] = TERMINAL_LOCATOR_ENV.wezterm;
  return { env: { [paneKey]: paneId, [socketKey]: socket } };
}

/**
 * spawn 后给新 pane 所在 tab（新窗时连 window 一起）命名 = 项目目录名。wezterm
 * pane 标题要等宿主 shell 的 OSC 序列上报，启动后有几秒空窗——期间 OS 窗口标题
 * 停在「未命名」，多个窗口并排时人眼与抬窗认窗都抓瞎。这里在落子那一刻就用
 * `cli set-tab-title` 先写上项目名（窗口标题跟随活动 tab），宿主第一帧 OSC 到达
 * 后自然覆盖，不冲突。失败尽力而为：命名是锦上添花，不影响落子。
 */
async function renameWeztermTab(
  socket: string,
  paneId: string,
  dir: string,
  newWindow: boolean,
): Promise<void> {
  const title = basename(dir);
  try {
    await weztermCli(['cli', 'set-tab-title', '--pane-id', paneId, title], socket);
    if (newWindow) await weztermCli(['cli', 'set-window-title', '--pane-id', paneId, title], socket);
  } catch {
    /* 尽力而为 */
  }
}

/**
 * 新窗最大化收尾（win32）：`gui-startup` 的 maximize 钩子只在 GUI 冷启动时触发、
 * 吃不到 `cli spawn --new-window`，只能事后按 HWND 补一刀。认窗 = 「OS 窗口标题 =
 * 该窗口某个 pane 的标题」（与 win-raise 同一关系），等 pane 标题上报（shell 起
 * 来要一两拍）→ 标题在该 GUI 进程的顶层窗口里唯一命中才 maximize；歧义/等不到
 * 静默放弃（最大化是锦上添花，不值得为它猜窗）。
 */
export async function maximizeWeztermWindow(socket: string, paneId: string): Promise<void> {
  try {
    const guiPid = weztermGuiPidOf(socket);
    if (guiPid === null) return;
    // 兜底快照先拍：spawn 已发生、新 HWND 出现得比 pane 标题上报早得多，
    // 一记快照 diff 命中就免去后面整段标题轮询（命中 = 竞态已被绕开）。
    const before = await winListOwnedHwnds(guiPid);
    let title: string | null = null;
    for (let i = 0; i < 10 && !title; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const panes = await weztermCli(['cli', 'list', '--format', 'json'], socket);
      const found = parseWeztermPanes(panes?.ok ? panes.out : null).find((p) => String(p.paneId) === paneId);
      title = found?.title ?? null;
    }
    if (title) {
      await winMaximizeTerminalWindow({ guiPid, titles: [title] });
      return;
    }
    // 标题等不到（上报延迟/格式异常）：按快照 diff 认新窗——新增的那个 HWND
    // 就是刚 spawn 的窗口，按 HWND 直打最大化，不再依赖标题时序。
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 400));
      const added = (await winListOwnedHwnds(guiPid)).filter((h) => !before.includes(h));
      if (added.length === 1) {
        await winMaximizeByHwnd(added[0]!);
        return;
      }
    }
  } catch {
    // 尽力而为： maximize 失败不影响落子结果
  }
}
