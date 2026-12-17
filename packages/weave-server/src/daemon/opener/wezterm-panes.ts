import { createHash } from 'node:crypto';
import { TERMINAL_LOCATOR_ENV } from '@weavecode/core';

export interface WeztermPaneInfo {
  windowId: number;
  tabId: number;
  paneId: number;
  cwd: string | null;
  left: number;
  top: number;
  /** 该 pane 是否当前聚焦（多终端弹窗的排序信号之一）。 */
  isActive: boolean;
  /** pane 标题（claude 的 OSC 标题）——弹窗标签的素材，缺省回落窗口/Tab 号。 */
  title: string | null;
  /** OS 窗口级标题（wezterm 自报，同窗全体 pane 同值）。 */
  windowTitle: string | null;
}

export type WeztermDirection = 'right' | 'bottom';

/** 分屏落点：把哪个 pane 往哪个方向切。 */
export interface WeztermSplitTarget {
  paneId: number;
  direction: WeztermDirection;
}

/** 解析 `cli list --format json`；坏输入安全落空（上层转新窗口/回退）。 */
export function parseWeztermPanes(jsonText: string | null): WeztermPaneInfo[] {
  if (!jsonText) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const panes: WeztermPaneInfo[] = [];
  for (const r of rows) {
    const row = r as Record<string, unknown>;
    if (typeof row?.pane_id !== 'number' || typeof row?.tab_id !== 'number') continue;
    panes.push({
      windowId: typeof row.window_id === 'number' ? row.window_id : 0,
      tabId: row.tab_id,
      paneId: row.pane_id,
      cwd: typeof row.cwd === 'string' ? row.cwd : null,
      left: typeof row.left_col === 'number' ? row.left_col : 0,
      top: typeof row.top_row === 'number' ? row.top_row : 0,
      isActive: row.is_active === true,
      title: typeof row.title === 'string' && row.title ? row.title : null,
      // OS 窗口级标题（wezterm 自报的窗口标题，全体 pane 同值）：标题认窗的
      // 窗口级信号——比「活动 pane 标题」稳一拍（pane 切换时 OS 标题停旧帧，
      // window_title 反映窗口自认的标题）。
      windowTitle:
        typeof row.window_title === 'string' && row.window_title ? row.window_title : null,
    });
  }
  return panes;
}

/** file:/// URL/本地路径 → 规范比较键：统一斜杠、去尾斜杠，win 下压大小写。 */
export function normalizeDirKey(raw: string | null, platform: NodeJS.Platform): string | null {
  if (!raw) return null;
  let s = raw;
  if (s.startsWith('file://')) {
    s = s.slice('file://'.length);
    try {
      s = decodeURIComponent(s);
    } catch {
      return null;
    }
    // win：file:///D:/x → D:/x；posix：file:///tmp/x → /tmp/x
    if (platform === 'win32') s = s.replace(/^\//, '');
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return null;
  return platform === 'win32' ? s.toLowerCase() : s;
}

/** 跨 mux 摊平的 pane 行：计数只需 (mux 判别键, windowId, tabId, cwd)。 */
export interface WeztermMuxPane {
  muxKey: string;
  windowId: number;
  /** tab 号（可见屏幕）；不给 = 该后端没有 tab 概念，按窗口计。 */
  tabId?: number;
  cwd: string | null;
}

/**
 * 已打开终端计数，单位 = 各后端的**可见屏幕**（与会话终端选择弹窗的选项同一
 * 口径）：distinct (mux, windowId, tabId)、任一 pane cwd 命中即计——不是分屏
 * pane 数、也不是会话数。同一屏多个 pane 同属一目录只计 1。
 */
export function countWindowsByDir(
  dirs: readonly string[],
  panes: readonly WeztermMuxPane[],
  platform: NodeJS.Platform = process.platform,
): Map<string, number> {
  const keys = dirs.map((d) => normalizeDirKey(d, platform));
  const screens = dirs.map(() => new Set<string>());
  for (const pane of panes) {
    const cwdKey = normalizeDirKey(pane.cwd, platform);
    if (!cwdKey) continue;
    const screen = pane.tabId == null
      ? `${pane.muxKey}#${pane.windowId}`
      : `${pane.muxKey}#${pane.windowId}#${pane.tabId}`;
    for (let i = 0; i < dirs.length; i++) {
      if (keys[i] !== null && keys[i] === cwdKey) screens[i]!.add(screen);
    }
  }
  return new Map(dirs.map((d, i) => [d, screens[i]!.size]));
}

/**
 * 单个终端（一个**可见屏幕** = wezterm 的一个 tab）的 pane 上限：网格 1 2 /
 * 3 4 / 5 6 长满即停，再要新会话就只能新开窗口。各终端后端的「可见屏幕」定义
 * 不同——不支持分屏的后端（Terminal.app / 纯 shell preset）没有「挤在同一个
 * 可见屏幕里」这回事，不设限：每个会话各占一个窗口/tab。
 */
export const MAX_PANES_PER_SCREEN = 6;

/** 匹配 pane 最多、且还放得下的 tab 复用（平手取最早 tab）；满的 tab 跳过，
 *  于是「同一个可见屏幕长满了」自然落到新窗口。tab 内完整 pane 集合参与布局。 */
function pickWeztermTab(key: string, panes: WeztermPaneInfo[], platform: NodeJS.Platform) {
  const matches = new Map<number, number>();
  const totals = new Map<number, number>();
  for (const p of panes) {
    totals.set(p.tabId, (totals.get(p.tabId) ?? 0) + 1);
    if (normalizeDirKey(p.cwd, platform) === key) {
      matches.set(p.tabId, (matches.get(p.tabId) ?? 0) + 1);
    }
  }
  let bestTab: number | null = null;
  let bestCount = 0;
  for (const [tabId, count] of matches) {
    if ((totals.get(tabId) ?? 0) >= MAX_PANES_PER_SCREEN) continue;
    if (bestTab === null || count > bestCount || (count === bestCount && tabId < bestTab)) {
      bestTab = tabId;
      bestCount = count;
    }
  }
  return bestTab;
}

/**
 * 一个 tab 内的网格生长：网格按 1 2 / 3 4 / 5 6 生长 —— 首个分屏向右开列，
 * 之后矮列的底格向下延伸，等高取左列。坐标用 `cli list` 报的 left_col/top_row，
 * 用户手工增删 pane 后依旧推导得出，不落持久状态。长满 `MAX_PANES_PER_SCREEN`
 * 即无落点（null）——调用方据此新开窗口。
 */
export function planWeztermGrid(tabPanes: WeztermPaneInfo[]): WeztermSplitTarget | null {
  if (tabPanes.length === 0 || tabPanes.length >= MAX_PANES_PER_SCREEN) return null;
  if (tabPanes.length === 1) return { paneId: tabPanes[0]!.paneId, direction: 'right' };
  // 列 = left 值分组（升序）；单列 → 底格向右开第二列；多列 → 矮列底格向下
  const columns = new Map<number, WeztermPaneInfo[]>();
  for (const p of tabPanes) {
    const col = columns.get(p.left) ?? [];
    col.push(p);
    columns.set(p.left, col);
  }
  const ordered = [...columns.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, ps]) => [...ps].sort((a, b) => b.top - a.top));
  if (ordered.length === 1) {
    return { paneId: ordered[0]![0]!.paneId, direction: 'right' };
  }
  let target = ordered[0]!;
  for (const col of ordered) {
    if (col.length < target.length) target = col;
  }
  return { paneId: target[0]!.paneId, direction: 'bottom' };
}

/**
 * 同项目复用布局：挑「cwd 匹配该项目的 pane 最多、且有空间」的 tab（平手取最早
 * tab），再按 tab 内网格生长推导落点；匹配的 tab 全满 = 无落点（null → 新窗口）。
 */
export function planWeztermReuse(
  dir: string,
  panes: WeztermPaneInfo[],
  platform: NodeJS.Platform = process.platform,
): WeztermSplitTarget | null {
  const key = normalizeDirKey(dir, platform);
  if (!key) return null;
  const tabId = pickWeztermTab(key, panes, platform);
  if (tabId === null) return null;
  return planWeztermGrid(panes.filter((p) => p.tabId === tabId));
}

/** 新项目窗：最近活跃 client 的 workspace（拿不到就省略，进 mux 默认 workspace）。 */
export function planWeztermNewWindow(dir: string, workspace: string | null): string[] {
  const args = ['cli', 'spawn', '--new-window', '--cwd', dir];
  if (workspace) args.push('--workspace', workspace);
  return args;
}

/**
 * 会话终端可附加目标（多终端弹窗的选项）：一个终端窗口内的一个 tab（wezterm
 * 的 tab 含分屏 pane，即一个可见屏幕；Terminal.app 的 tab 即整面）。id 不透明、
 * 格式归各后端（wezterm `<mux 短哈希>:<windowId>:<tabId>`，Terminal.app
 * `terminal:<win>:<tab>`）。
 */
export interface AttachTarget {
  id: string;
  windowId: number;
  tabId: number;
  /** tab 聚焦 pane 的标题（claude 的 OSC 标题）；null 由前端回落「窗口 W · Tab T」文案。 */
  title: string | null;
  /** cwd 命中请求目录的 pane 数 / 该 tab 总 pane 数。 */
  matchCount: number;
  paneCount: number;
  /** 该 tab 内含聚焦 pane（窗口正看着它）。 */
  active: boolean;
  /** 这个可见屏幕已长满（pane 数到上限）：前端置灰，后端定点附加明确拒绝。 */
  full: boolean;
  /** 本卡片上 cwd 命中本项目的 pane（可关的那几个，表示法同 prompt pane id）；
   *  给不出 = 该后端关不了远程 pane，前端不摆关闭键。 */
  paneIds?: string[];
  /** 该 tab 聚焦 pane 的 cwd（opt-in 全量清单里识别别的项目用；缺省不给）。 */
  cwd?: string | null;
}

/**
 * mux socket → 不透明短标识（不回传本机路径）。**按比较键取哈希**：同一 socket
 * 有两种形态（wezterm 注进 pane env 的是混合分隔符，目录拼出来的是全反斜杠），
 * 裸串哈希会给同一实例发两个 id，投递时按 id 反查就落空。
 */
export function weztermMuxKey(socket: string): string {
  return createHash('sha256')
    .update(normalizeDirKey(socket, process.platform) ?? socket)
    .digest('hex')
    .slice(0, 8);
}

/**
 * 层② 定位（纯函数）：hook 上报的 pane env × 活 mux 表 → prompt pane id。
 * 键缺、socket 对不上活 mux、pane 号已不在 = null（宁可回落，不猜）。
 */
export function weztermPaneFromEnv(
  env: Record<string, string>,
  muxes: readonly { socket: string; panes: readonly { paneId: number }[] }[],
  platform: NodeJS.Platform,
): string | null {
  const [paneKey, socketKey] = TERMINAL_LOCATOR_ENV.wezterm;
  const pane = env[paneKey];
  const socket = env[socketKey];
  if (!pane || !socket) return null;
  const key = normalizeDirKey(socket, platform);
  const mux = muxes.find((m) => normalizeDirKey(m.socket, platform) === key);
  if (!mux || !mux.panes.some((p) => String(p.paneId) === pane)) return null;
  return `${weztermMuxKey(mux.socket)}:${pane}`;
}

/**
 * 会话所在的**可见屏幕**（终端里的一块屏 = wezterm 一个 tab）：会话列表按它分块
 * ——同一块屏上的会话聚在一起。id 不透明、格式归后端，只作分组键；窗口/Tab 号
 * 与同窗口 tab 数供块头文案（Tab 号只在同窗口多 tab 时有意义）。
 */
export interface SessionTerminal {
  id: string;
  windowId: number;
  tabId: number;
  tabsInWindow: number;
  /** 多 wezterm 实例并存时的实例序号（1 起，socket 候选序 = 新→旧）；单实例缺席
   *  ——块头「终端 0」在双实例下会重名，靠它区分。 */
  instance?: number;
}

/**
 * 会话 → 可见屏幕（纯函数）：hook 上报的 pane env × 活 mux 表 × 这轮的候选清单。
 * 三态各司其职——屏幕 = 反查到了；`null` = **确认不在了**（pane 已关 / 换了 mux /
 * 整个 GUI 没了）；**缺键 = 这轮没探到但实例还活着**（探活闸跳过、冷却、超时），
 * web 据此保留上次分块。探活闸的冷却窗与偶发失败都会让 mux 短暂不在枚举表里，
 * 把它们写成 null 就是「同一个终端的会话莫名掉出分块」的成因——分不清「没查」
 * 与「查了没有」。
 */
export function sessionScreensFromEnvs(
  envs: Record<string, Record<string, string>>,
  muxes: readonly { socket: string; panes: readonly WeztermPaneInfo[] }[],
  /** 这轮认定还活着的 socket（`weztermSocketCandidates` 口径 = 枚举成功 ∪ 探活
   *  失败/被闸跳过）：不在枚举表里却在这里面 = 只是这轮没探到。 */
  candidates: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, SessionTerminal | null> {
  const [paneKey, socketKey] = TERMINAL_LOCATOR_ENV.wezterm;
  const aliveKeys = new Set(candidates.map((s) => normalizeDirKey(s, platform)));
  // 多实例并存时块头「终端 0」会重名：socket 候选序（新→旧）派实例号。
  const instanceOf = new Map(
    candidates.map((socket, i) => [normalizeDirKey(socket, platform), i + 1] as const),
  );
  const multiInstance = muxes.length > 1;
  const out: Record<string, SessionTerminal | null> = {};
  for (const [sessionId, env] of Object.entries(envs)) {
    const paneId = env[paneKey];
    const socket = env[socketKey];
    const mux = socket
      ? muxes.find((m) => normalizeDirKey(m.socket, platform) === normalizeDirKey(socket, platform))
      : undefined;
    const pane = mux?.panes.find((p) => String(p.paneId) === paneId);
    if (mux) {
      out[sessionId] = pane
        ? {
            id: `${weztermMuxKey(mux.socket)}:${pane.windowId}:${pane.tabId}`,
            windowId: pane.windowId,
            tabId: pane.tabId,
            tabsInWindow: new Set(
              mux.panes.filter((p) => p.windowId === pane.windowId).map((p) => p.tabId),
            ).size,
            ...(multiInstance
              ? { instance: instanceOf.get(normalizeDirKey(mux.socket, platform)) }
              : {}),
          }
        : null;
      continue;
    }
    if (socket && aliveKeys.has(normalizeDirKey(socket, platform))) continue;
    out[sessionId] = null;
  }
  return out;
}

/** 目标 id ↔ (mux, window, tab) 解码；坏 id → null。 */
export function parseAttachTargetId(
  id: string,
): { muxKey: string; windowId: number; tabId: number } | null {
  const m = /^([0-9a-f]{8}):(\d+):(\d+)$/.exec(id);
  if (!m) return null;
  return { muxKey: m[1]!, windowId: Number(m[2]), tabId: Number(m[3]) };
}

/**
 * 目标列表（纯函数）：**只列本项目名下的 tab**（至少一个 pane 的 cwd 命中该目录）
 * ——别的项目的终端不进来，用户不必在一堆无关窗口里挑。空表语义 = 该项目没有
 * 终端开着（调用方据此直接开新窗，而不是弹一个空选择框）。
 *
 * 排序（最近活跃从上往下）：① 整个 wezterm 实例更近活跃（mux 的 client idle
 * 更小）在前；② 同实例内含聚焦 pane 的 tab 在前；③ 其余按 tabId 降序（tab 越晚
 * 创建越可能更近用过）。`cli list` 不报任何时间戳，这是可得信号下的最佳近似。
 *
 * `includeForeign`（opt-in）：非本项目 tab 也进候选（本项目的排前、附带 cwd）——
 * 跨项目分屏（演示双会话并排）的落点选择用；默认关，弹窗现状一概不变。
 */
export function attachTargetsFromMuxes(
  dir: string,
  muxes: readonly { socket: string; idleMs: number; panes: WeztermPaneInfo[] }[],
  platform: NodeJS.Platform = process.platform,
  includeForeign = false,
): AttachTarget[] {
  const key = normalizeDirKey(dir, platform);
  if (!key && !includeForeign) return [];
  const out: AttachTarget[] = [];
  for (const mux of [...muxes].sort((a, b) => a.idleMs - b.idleMs)) {
    const muxKey = weztermMuxKey(mux.socket);
    const byTarget = new Map<string, WeztermPaneInfo[]>();
    for (const p of mux.panes) {
      const k = `${p.windowId}:${p.tabId}`;
      const list = byTarget.get(k) ?? [];
      list.push(p);
      byTarget.set(k, list);
    }
    const rows: AttachTarget[] = [];
    for (const [k, panes] of byTarget) {
      const mine = key ? panes.filter((p) => normalizeDirKey(p.cwd, platform) === key) : [];
      if (mine.length === 0 && !includeForeign) continue; // 非本项目终端 → 不进候选
      const windowId = Number(k.slice(0, k.indexOf(':')));
      const tabId = Number(k.slice(k.indexOf(':') + 1));
      const focus = panes.find((p) => p.isActive) ?? panes[0]!;
      rows.push({
        id: `${muxKey}:${windowId}:${tabId}`,
        windowId,
        tabId,
        title: focus.title,
        matchCount: mine.length,
        paneCount: panes.length,
        active: panes.some((p) => p.isActive),
        full: panes.length >= MAX_PANES_PER_SCREEN,
        // 与 listProjectPanes 同一表示法（`<mux 短哈希>:<paneId>`）：关卡片时原样喂给
        // closeTerminalsIn，项目外的 pane 不动。
        ...(mine.length > 0 ? { paneIds: mine.map((p) => `${muxKey}:${p.paneId}`) } : {}),
        // opt-in 全量清单里带聚焦 pane 的 cwd：调用方识别别的项目用
        ...(includeForeign ? { cwd: focus.cwd } : {}),
      });
    }
    rows.sort((a, b) => Number(b.active) - Number(a.active) || b.tabId - a.tabId);
    out.push(...rows);
  }
  return out;
}
