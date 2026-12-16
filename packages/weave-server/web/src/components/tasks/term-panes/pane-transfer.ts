import { useSyncExternalStore } from 'react';
import { routeToPath } from '@/lib/route';
import {
  type DropSide,
  type LayoutNode,
  decodeLayout,
  encodeLayout,
  gridFill,
  paneIdsOf,
  placePane,
  removePane,
  adjustWeights as adjustWeightsTree,
} from './pane-layout';

/**
 * 弹出框架页的 storage 协议（schema 2）：一个框架页 = **一个项目**的多 pane 面
 * （wezterm 贴 pane 同款，最多 MAX_PANES 个；同项目的会话都挂这一页）。
 * 记录只存视图元信息（实例 id / 会话 id / 布局树），不存命令、输入、输出或凭据。
 * 主窗与弹出窗都经这里读写同一份记录（storage 事件回读），两窗状态天然同源。
 */

export const FRAME_MAX_PANES = 6;
/** 移动端（触屏 + 窄屏）框架页上限：一屏只容得下上下/左右两格。 */
export const FRAME_MAX_PANES_MOBILE = 2;

/** 移动端判据（触屏指针 + 窄视口；桌面大触屏不算——那有空间摆多格）。 */
export function isMobileViewport(): boolean {
  try {
    return (
      window.matchMedia('(hover: none), (pointer: coarse)').matches &&
      window.matchMedia('(max-width: 1023px)').matches
    );
  } catch {
    return false;
  }
}

/** 本端当前生效的 pane 上限：随窗口长宽自适应（移动端 2 / 小窗 2 / 中窗 4 / 大窗 6）。
 *  参数化口，别写死调用。 */
export function frameMaxPanes(): number {
  if (isMobileViewport()) return FRAME_MAX_PANES_MOBILE;
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w < 900 || h < 560) return 2;
  if (w < 1280 || h < 760) return 4;
  return FRAME_MAX_PANES;
}

/** 自动插入侧：按窗口长宽比定行列方向（宽 → 右列、高 → 下行、近似方 → 右列）。 */
export function frameInsertSide(): 'right' | 'bottom' {
  if (isMobileViewport()) {
    try {
      return window.matchMedia('(orientation: portrait)').matches ? 'bottom' : 'right';
    } catch {
      return 'bottom';
    }
  }
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (h >= w * 1.1) return 'bottom';
  return 'right';
}

/** 框架页内的一个视图（pane 内容）。 */
export type FrameView =
  | { kind: 'terminal'; instanceId: string; label: string; sessionId: string }
  | { kind: 'conversation'; label: string; sessionId: string };

export type PaneTransfer = {
  schema: 2;
  frameId: string;
  /** 归属项目（同项目会话全挂这一页；主窗据此路由终端按钮）。 */
  projectId: number;
  projectLabel: string;
  state: 'active' | 'returning';
  /** 打开时的首个视图（会话对话）。后续 pane 的增减走 views/layout。 */
  seedSessionId: string;
  label: string;
  /** paneId → 视图。paneId 即布局树叶子 id（`v:` 前缀 + 会话 id + kind）。 */
  views: Record<string, FrameView>;
  /** 布局树（encodeLayout 序列化）；null = 单 pane 免布局。 */
  layout: string | null;
};

type PaneInput = {
  projectId: number;
  projectLabel: string;
  sessionId: string;
  label: string;
  /** 终端 pane 弹出（TerminalPanes.popout）：seed 页除对话外贴的终端实例。
   *  会话弹出（TasksPanel.popoutConversation）不带 = 页里只有对话。 */
  terminalInstance?: string;
};

const PREFIX = 'weave:pane-frame:';
const WINDOW_PREFIX = 'weave-pane:';
const CHANGE = 'weave:pane-frames-changed';
const ALIVE_PREFIX = 'weave:pane-win:';
const CLOSE_PREFIX = 'weave:pane-frame-close:';

/** crypto.randomUUID 只在安全上下文有——HTTP 局域网访问没有。 */
function uuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// —— 持窗存活账（跨窗聚焦用）——
// 弹出窗挂载登记、卸载注销（键 = frameId）。**聚焦不再借 window.name 锚**
// （`window.open('', name)` 名字命不中已开窗时本就会开一枚新 about:blank——
// 重启/杀进程后 unload 没跑、存活键成幽灵，主窗误判「活着」→ 每次点卡片
// 都弹空窗；PWA standalone 连 named-window 复用登记都没有，恒开空窗）。
// 全平台统一走 flashPane 广播：弹出窗收到后自己 focus + 亮边框（无跨窗句柄、
// 无开窗副作用）。存活账只剩一个消费者：下方的死键清扫。

/** 弹出窗登记自己活着（PaneFramePage 挂载即调）。 */
export function markFrameWindowAlive(frameId: string): void {
  try {
    localStorage.setItem(ALIVE_PREFIX + frameId, '1');
  } catch {
    /* 写不进只是清扫账缺一行，无功能影响 */
  }
}

/** 弹出窗注销（卸载即调）。 */
export function markFrameWindowDead(frameId: string): void {
  try {
    localStorage.removeItem(ALIVE_PREFIX + frameId);
  } catch {
    /* 同上 */
  }
}

/** 前台化持窗：恒走 flashPane 广播（见上——window.name 锚聚焦已退役）。
 *  顺手摘死映射（记录已删 = 窗必死，键是残留）。恒回 false：调用方本就
 *  把它当「尽力而为」，flashPane 是唯一认领通道。 */
export function focusFrameWindow(frameId: string): boolean {
  let alive = false;
  let frameLive = false;
  try {
    alive = localStorage.getItem(ALIVE_PREFIX + frameId) !== null;
    frameLive = localStorage.getItem(PREFIX + frameId) !== null;
  } catch {
    return false;
  }
  if (!frameLive && alive) markFrameWindowDead(frameId);
  return false;
}

export function frameLayoutOf(frame: PaneTransfer): LayoutNode | null {
  const node = decodeLayout(frame.layout);
  // 布局里引用了缺失视图的叶子剔除（孤儿清扫，同 term-pane-store）
  let cur = node;
  const valid = new Set(Object.keys(frame.views));
  while (cur) {
    const orphans = paneIdsOf(cur).filter((id) => !valid.has(id));
    if (orphans.length === 0) break;
    cur = removePane(cur, orphans[0]!);
  }
  return cur;
}

export function validPaneTransfer(value: unknown): value is PaneTransfer {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<PaneTransfer>;
  if (p.schema !== 2 || typeof p.frameId !== 'string' || typeof p.label !== 'string') return false;
  if (p.state !== 'active' && p.state !== 'returning') return false;
  if (!Number.isInteger(p.projectId) || typeof p.projectLabel !== 'string' || typeof p.seedSessionId !== 'string') return false;
  if (!p.views || typeof p.views !== 'object') return false;
  for (const v of Object.values(p.views)) {
    if (!v || typeof v !== 'object') return false;
    const view = v as Partial<FrameView>;
    if (typeof view.label !== 'string' || typeof view.sessionId !== 'string') return false;
    if (view.kind === 'terminal') {
      if (typeof view.instanceId !== 'string' || view.instanceId.length === 0) return false;
    } else if (view.kind !== 'conversation') return false;
  }
  return true;
}

export function readPaneTransfer(frameId = window.name.startsWith(WINDOW_PREFIX) ? window.name.slice(WINDOW_PREFIX.length) : ''): PaneTransfer | null {
  if (!frameId) return null;
  try {
    const p: unknown = JSON.parse(localStorage.getItem(PREFIX + frameId) ?? 'null');
    return validPaneTransfer(p) && p.frameId === frameId ? p : null;
  } catch {
    return null;
  }
}

function writeFrame(frame: PaneTransfer): void {
  localStorage.setItem(PREFIX + frame.frameId, JSON.stringify(frame));
  changed();
}

function frames(): PaneTransfer[] {
  const result: PaneTransfer[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    const frame = readPaneTransfer(key.slice(PREFIX.length));
    if (frame) result.push(frame);
  }
  return result;
}

function changed(): void {
  window.dispatchEvent(new Event(CHANGE));
}

export function subscribePaneFrames(listener: () => void): () => void {
  const storage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(PREFIX)) listener();
  };
  window.addEventListener('storage', storage);
  window.addEventListener(CHANGE, listener);
  return () => {
    window.removeEventListener('storage', storage);
    window.removeEventListener(CHANGE, listener);
  };
}

// 快照用序列化字符串保持引用稳定。
function snapshot(): string {
  return JSON.stringify(frames());
}

export function usePaneFrames(): PaneTransfer[] {
  return JSON.parse(useSyncExternalStore(subscribePaneFrames, snapshot)) as PaneTransfer[];
}

/** 某项目的框架页（active 态；同项目恒同一页——已有即复用，不另开窗）。 */
export function frameOfProject(projectId: number): PaneTransfer | null {
  return frames().find((p) => p.projectId === projectId && p.state === 'active') ?? null;
}

/** 会话的视图 paneId（一个会话可同时有对话 + 终端两个视图，kind 区分）。 */
export function viewIdOf(sessionId: string, kind: 'conversation' | 'terminal'): string {
  return `${kind}:${sessionId}`;
}

/** 落一个新的框架页（openPaneFrame 的「无已有页」路径抽出复用：溢出开新窗同走这里）。 */
function spawnPaneFrame(pane: PaneInput, features: string): string {
  const frameId = uuid();
  const viewId = viewIdOf(pane.sessionId, 'conversation');
  const terminalViewId = pane.terminalInstance
    ? viewIdOf(`terminal:${pane.terminalInstance}`, 'terminal')
    : null;
  const views: Record<string, FrameView> = {
    [viewId]: { kind: 'conversation', label: pane.label, sessionId: pane.sessionId },
  };
  if (pane.terminalInstance) {
    views[terminalViewId!] = {
      kind: 'terminal',
      instanceId: pane.terminalInstance,
      label: pane.label,
      sessionId: pane.sessionId,
    };
  }
  const descriptor: PaneTransfer = {
    schema: 2,
    frameId,
    projectId: pane.projectId,
    projectLabel: pane.projectLabel,
    state: 'active',
    seedSessionId: pane.sessionId,
    label: pane.label,
    views,
    // 双视图（终端 pane 弹出）= 对话一面、终端另一面；排布方向跟窗口长宽比走
    layout: terminalViewId
      ? encodeLayout({
          kind: 'split',
          dir: frameInsertSide() === 'bottom' ? 'col' : 'row',
          children: [{ kind: 'pane', paneId: viewId }, { kind: 'pane', paneId: terminalViewId }],
          weights: [0.5, 0.5],
        })
      : null,
  };
  localStorage.setItem(PREFIX + frameId, JSON.stringify(descriptor));
  const popup = window.open(routeToPath({ kind: 'pane-frame' }), WINDOW_PREFIX + frameId, features);
  if (!popup) {
    finishPaneFrame(frameId);
    throw new Error('浏览器阻止了弹出窗口，请允许本站弹窗后重试。');
  }
  changed();
  // 只探浏览器窗口是否关闭，不把后台标签页的节流误判成失联。
  // 持窗存活账由弹出窗自报（挂载登记/卸载注销）——这里不代管引用。
  const timer = window.setInterval(() => {
    if (!popup.closed) return;
    window.clearInterval(timer);
    finishPaneFrame(frameId);
  }, 1000);
  return frameId;
}

export function openPaneFrame(pane: PaneInput, features: string): string {
  const existing = frameOfProject(pane.projectId);
  if (existing) {
    // 同项目的第二扇对话：贴进已有框架页（幂等）再聚焦——只聚焦不贴的话，
    // 后续会话点「弹出」没反应，像是被第一扇挡死了。
    const res = attachFrameView(existing.frameId, { kind: 'conversation', label: pane.label, sessionId: pane.sessionId });
    // 终端 pane 弹出：终端视图一并贴（同实例已在页里 = 幂等）。
    if (pane.terminalInstance) {
      attachFrameView(existing.frameId, {
        kind: 'terminal',
        instanceId: pane.terminalInstance,
        label: pane.label,
        sessionId: pane.sessionId,
      });
    }
    focusFrameWindow(existing.frameId);
    // 满 6（移动端 2）：贴不进 = 另开一页容纳（一个项目的框架页可以有多扇）。
    if (!res.ok) return spawnPaneFrame(pane, features);
    return existing.frameId;
  }
  return spawnPaneFrame(pane, features);
}

/** 顺序贴落位：标准网格补缺，非网格形回落末位右侧插入。单 pane 页 layout 为
 *  null——必须从**已有视图**起树，拿新视图起树会把原 pane 挤出布局。 */
function sequentialLayout(
  node: LayoutNode | null,
  viewId: string,
  firstViewId: string,
  maxPanes: number,
): LayoutNode | null {
  const base: LayoutNode = node ?? { kind: 'pane', paneId: firstViewId };
  return gridFill(base, viewId) ?? placePane(base, paneIdsOf(base).at(-1)!, null, 'right', viewId, maxPanes);
}

/** 往框架页贴一个视图（wezterm 贴 pane）：显式指定锚与落侧的走原插入；
 *  未指定（主窗终端按钮等「顺序贴」路径）走网格补缺（gridFill，1 2 / 3 4 …
 *  行优先填空格，用户裁决 2026-12-08）——拖拽投放带锚/侧的照旧精确落位。
 *  会话已有同 kind 视图 = 幂等（聚焦不重挂）；满上限拒绝（调用方决定是否另开窗）。 */
export function attachFrameView(
  frameId: string,
  view: FrameView,
  anchorPaneId?: string,
  side?: DropSide,
): { ok: boolean; reason?: 'limit' } {
  const frame = readPaneTransfer(frameId);
  if (!frame) return { ok: false };
  const viewId = viewIdOf(view.sessionId, view.kind);
  if (frame.views[viewId]) return { ok: true };
  if (Object.keys(frame.views).length >= frameMaxPanes()) return { ok: false, reason: 'limit' };
  const views = { ...frame.views, [viewId]: view };
  const layout = frameLayoutOf(frame);
  const nextLayout =
    anchorPaneId == null && side == null
      ? sequentialLayout(layout, viewId, Object.keys(frame.views)[0] ?? viewId, frameMaxPanes())
      : (() => {
          // 锚 = 已有 pane 的最后一个叶子；layout 为 null（单 pane 页）时兜底树也
          // 必须是**已有视图**而非新视图——拿新视图当锚（或直接把布局写成只有
          // 新视图）会把旧 pane 挤出布局（新 pane「覆盖」旧 pane）。
          const anchor = anchorPaneId ?? paneIdsOf(layout ?? { kind: 'pane', paneId: Object.keys(frame.views)[0] ?? viewId }).at(-1)!;
          return placePane(
            layout ?? { kind: 'pane', paneId: anchor },
            anchor,
            null,
            side ?? frameInsertSide(),
            viewId,
            frameMaxPanes(),
          );
        })();
  if (!nextLayout) return { ok: false };
  writeFrame({ ...frame, views, layout: encodeLayout(nextLayout) });
  return { ok: true };
}

/** 框架页内 pane 换位（四象限/中心换位）：只挪布局树里的叶子，视图与实例不变。 */
export function moveFrameView(frameId: string, paneId: string, targetPaneId: string, side: DropSide): void {
  if (paneId === targetPaneId) return;
  const frame = readPaneTransfer(frameId);
  if (!frame) return;
  const layout = frameLayoutOf(frame);
  if (!layout) return;
  const next = placePane(layout, targetPaneId, paneId, side, undefined, frameMaxPanes());
  if (!next) return;
  writeFrame({ ...frame, layout: encodeLayout(next) });
}

/** 从框架页摘掉一个视图（pane 关闭；单 pane 时只清布局）。 */
export function detachFrameView(frameId: string, viewPaneId: string): void {
  const frame = readPaneTransfer(frameId);
  if (!frame || !frame.views[viewPaneId]) return;
  const views = { ...frame.views };
  delete views[viewPaneId];
  const layout = removePane(frameLayoutOf(frame) ?? ({ kind: 'pane', paneId: viewPaneId } as LayoutNode), viewPaneId);
  writeFrame({ ...frame, views, layout: layout ? encodeLayout(layout) : null });
}

/** 框架页里关掉一扇终端视图（不是收起回主窗）：摘视图并记下要关的实例，主窗据此清 pane 账。 */
export function closeFrameView(frameId: string, viewPaneId: string): void {
  const frame = readPaneTransfer(frameId);
  const view = frame?.views[viewPaneId];
  if (!frame || !view) return;
  if (view.kind === 'terminal') {
    try {
      localStorage.setItem(CLOSE_PREFIX + view.instanceId, '1');
    } catch {
      /* 写不进就退化为收起回主窗 */
    }
  }
  detachFrameView(frameId, viewPaneId);
}

/** 主窗对账：这扇弹出终端是否在框架页里被关掉（是则消费掉标记）。 */
export function takeClosedFrameView(instanceId: string): boolean {
  try {
    const key = CLOSE_PREFIX + instanceId;
    if (localStorage.getItem(key) === null) return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** 框架页记录里是否还挂着这个会话的终端视图（记录不在 = false；storage 不可用 = null）。 */
export function frameHasTerminalView(frameId: string, sessionId: string): boolean | null {
  try {
    const raw = localStorage.getItem(PREFIX + frameId);
    if (!raw) return false;
    const frame = JSON.parse(raw) as { views?: Record<string, { kind?: string; sessionId?: string }> };
    return Object.values(frame.views ?? {}).some((v) => v.kind === 'terminal' && v.sessionId === sessionId);
  } catch {
    return null;
  }
}

/** 分隔条拖动（path/index 来自 layoutGeometry 的 sep）。 */
export function adjustFrameWeights(frameId: string, path: number[], index: number, delta: number): void {
  const frame = readPaneTransfer(frameId);
  if (!frame) return;
  const layout = frameLayoutOf(frame);
  if (!layout) return;
  writeFrame({ ...frame, layout: encodeLayout(adjustWeightsTree(layout, path, index, delta)) });
}

/** 切回（逐视图）：视图元信息带回主窗（弹窗摘完最后一扇即自关）。
 *  不带视图 = 整页切回（单 pane 页时代语义，逐扇时代的整页收尾）。 */
export function reclaimPaneFrame(frameId: string, view?: { sessionId: string; kind: 'conversation' | 'terminal' }): void {
  const frame = readPaneTransfer(frameId);
  if (!frame) return;
  if (!view) {
    localStorage.setItem(PREFIX + frameId, JSON.stringify({ ...frame, state: 'returning' }));
    changed();
    return;
  }
  // key 形有历史两样（spawn 路径 terminal:terminal:<instanceId>），按内容认领不按 key
  const hit = Object.entries(frame.views).find(([, v]) => v.kind === view.kind && v.sessionId === view.sessionId);
  if (!hit) return;
  const [viewId] = hit;
  const views = { ...frame.views };
  delete views[viewId];
  const layout = removePane(frameLayoutOf(frame) ?? ({ kind: 'pane', paneId: viewId } as LayoutNode), viewId);
  localStorage.setItem(PREFIX + frameId, JSON.stringify({ ...frame, views, layout: layout ? encodeLayout(layout) : null }));
  changed();
}

/** 独立页卸载视图后确认归还；主窗收到记录删除才恢复原视图。 */
export function finishPaneFrame(frameId: string): void {
  localStorage.removeItem(PREFIX + frameId);
  changed();
}
