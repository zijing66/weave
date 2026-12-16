/**
 * Web 终端 pane 的窗口级 store（单向数据流：所有变更经这里的 action 走，
 * 组件只读快照）。两个摆放面共用一套 pane 账：右栏（panel）与全屏弹层（overlay）。
 * 同一实例全窗只允许一个 pane（PTY 几何单值，双 pane 互抢 resize）。
 * 持久化 = localStorage 快照（PTY 住在 Runtime Host、不随页面关——刷新后原样恢复）。
 */

import { useSyncExternalStore } from 'react';
import {
  MAX_PANES,
  type DropSide,
  type LayoutNode,
  decodeLayout,
  encodeLayout,
  gridFill,
  paneIdsOf,
  placePane,
  removePane,
  adjustWeights as adjustWeightsTree,
} from '@/components/popup/core/pane-layout';
import { popupSync } from '@/components/popup/core/sync';
import { findTerminalPopupWindow, rekeyTerminalPopupInstance, takeClosedFrameView } from './pane-transfer';

export type PaneSlot = 'panel' | 'overlay';

export interface PaneRecord {
  paneId: string;
  instanceId: string;
  label: string;
  slot: PaneSlot;
  /** 绑定的会话（panel 面的会话终端）：pane 与会话同生命周期，切会话即让位。
   *  overlay 面（项目级 shell）不带。 */
  sessionId?: string;
  /** 归属项目（渲染端按项目过滤跨窗共享账；存量 pane 无此字段照显）。 */
  projectId?: number;
  /** 连上后一次性注入的命令（带 \r；转窗/恢复都不补发）。 */
  initialCommand?: string;
  /** 已最小化（会话面板面的「—」= 收起不关，用户裁决 2026-12-12）：终端视图不渲染、
   *  账与布局位保留，点占位卡即恢复。全屏终端层的「—」直接移出 pane，不设此标记。 */
  minimized?: boolean;
  /** 实例已退出 / Host 已不报它（终端流终态）：没有进程要结束了，pane 头的按钮是
   *  X = 关闭（移除 pane）。 */
  exited?: boolean;
  /** 「查看退出现场」打开的 pane：实例本来就已退出，终端流报终态也不移除（它是来看
   *  退出输出的），只记下 exited——全屏层收起时清掉。 */
  viewExit?: boolean;
  /** 已弹出到独立窗口：本窗只留占位卡（不挂 xterm/WS），点切回即恢复。 */
  poppedOut?: boolean;
  /** 弹到哪个窗口（reclaim 定向 + 持窗失联自动恢复的判据）。 */
  poppedWinId?: string;
}

export interface TermPaneState {
  panes: Record<string, PaneRecord>;
  layouts: Record<PaneSlot, LayoutNode | null>;
  /** 每个摆放面的焦点 pane（键盘/输入权提示用）。 */
  active: Record<PaneSlot, string | null>;
}

const STORAGE_KEY = 'weave:term-panes';

let paneSeq = 0;
function newPaneId(): string {
  return `tp${Date.now().toString(36)}${(paneSeq++).toString(36)}`;
}

function emptyState(): TermPaneState {
  return { panes: {}, layouts: { panel: null, overlay: null }, active: { panel: null, overlay: null } };
}

function loadState(): TermPaneState {
  const state = emptyState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return state;
    const parsed = JSON.parse(raw) as {
      panes?: Record<string, PaneRecord>;
      layouts?: Record<string, string>;
      active?: Record<string, string | null>;
    };
    for (const slot of ['panel', 'overlay'] as PaneSlot[]) {
      const layout = decodeLayout(parsed.layouts?.[slot] ?? null);
      const ids = layout ? paneIdsOf(layout) : [];
      for (const paneId of ids) {
        const pane = parsed.panes?.[paneId];
        if (pane && typeof pane.instanceId === 'string') {
          // 全屏终端层的「—」不留账：存量账里带收起标记的 pane 读回来即恢复显示。
          state.panes[paneId] = { ...pane, paneId, slot, minimized: slot === 'overlay' ? undefined : pane.minimized };
        }
      }
      // 布局里引用了缺失 pane 的叶子剔除（孤儿清扫）
      let node = layout;
      const valid = new Set(Object.keys(state.panes).filter((id) => state.panes[id]!.slot === slot));
      while (node) {
        const orphans = paneIdsOf(node).filter((id) => !valid.has(id));
        if (orphans.length === 0) break;
        node = removePane(node, orphans[0]!);
      }
      state.layouts[slot] = node;
      state.active[slot] = null;
    }
  } catch {
    return emptyState();
  }
  return state;
}

let state: TermPaneState = typeof window === 'undefined' ? emptyState() : loadState();
const listeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function set(next: TermPaneState): void {
  state = next;
  for (const l of listeners) l();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const layouts: Record<string, string> = {};
    for (const slot of ['panel', 'overlay'] as PaneSlot[]) {
      if (state.layouts[slot]) layouts[slot] = encodeLayout(state.layouts[slot]!);
    }
    try {
      // poppedOut 不持久化：主窗刷新后 pane 回到本地显示（弹窗若还开着，两边同显
      // 由用户关掉一边；比「刷新后卡在占位、弹窗已死却无法恢复」安全）。
      const panes: Record<string, PaneRecord> = {};
      for (const [id, pane] of Object.entries(state.panes)) {
        panes[id] = { ...pane, poppedOut: false, poppedWinId: undefined };
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ panes, layouts }));
    } catch {
      /* 私隐模式等写不进就算了——内存态照常 */
    }
  }, 300);
}

export function getTermPaneState(): TermPaneState {
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTermPanes(): TermPaneState {
  return useSyncExternalStore(subscribe, getTermPaneState);
}

export interface OpenPaneInput {
  instanceId: string;
  label: string;
  slot: PaneSlot;
  initialCommand?: string;
  viewExit?: boolean;
  sessionId?: string;
  projectId?: number;
}

export interface OpenPaneResult {
  ok: boolean;
  reason?: 'limit' | 'duplicate' | 'other-window';
  paneId?: string;
}

/** 开一个 pane（新终端）。同实例在本窗已有 pane → 聚焦它；在别的窗口 → 拒绝。
 *  同会话已有 pane 但实例 id 变了（daemon 重启 / resume 换实例）→ 旧 pane 已死
 *  （TerminalView 只会显示「实例已退出」死黑），替换之。 */
export function openPane(input: OpenPaneInput, opts?: { fromDrop?: boolean; reclaim?: boolean }): OpenPaneResult {
  if (input.sessionId) {
    const stale = Object.values(state.panes).find(
      (p) => p.sessionId === input.sessionId && p.instanceId !== input.instanceId,
    );
    if (stale) closePane(stale.paneId);
  }
  const dup = Object.values(state.panes).find((p) => p.instanceId === input.instanceId);
  if (dup) {
    // 重复开同实例 = 聚焦；最小化中的顺手恢复（「—」收起后再点终端按钮回到原位）
    set({
      ...state,
      panes: { ...state.panes, [dup.paneId]: { ...dup, minimized: false } },
      active: { ...state.active, [dup.slot]: dup.paneId },
    });
    return { ok: false, reason: 'duplicate', paneId: dup.paneId };
  }
  // 跨窗投放进来时来源窗还挂着该实例（ack 后马上下）——presence 闸此时必假，跳过
  if (!opts?.fromDrop && !opts?.reclaim && popupSync.instanceShownElsewhere(input.instanceId)) return { ok: false, reason: 'other-window' };
  const panesOfSlot = Object.values(state.panes).filter((p) => p.slot === input.slot);
  if (panesOfSlot.length >= MAX_PANES) return { ok: false, reason: 'limit' };
  const paneId = newPaneId();
  const pane: PaneRecord = { paneId, ...input };
  const layout = state.layouts[input.slot];
  // 落位（用户裁决 2026-12-08「以现状为准、按顺序补齐缺失 pane 的位置」）：
  // 标准网格形 → 行优先补第一个空格（1 2 / 3 4 …；半行如 1 2 / 3 补成 1 2 / 4 3，
  // 已有 pane 不动）；手排过的树（拖拽换位/调权）不碰，沿用原「末位右侧」落位。
  const nextLayout = gridFill(layout, paneId) ?? (layout
    ? placePane(layout, paneIdsOf(layout).at(-1)!, null, 'right', paneId)
    : ({ kind: 'pane', paneId } as LayoutNode));
  if (!nextLayout) return { ok: false, reason: 'limit' };
  set({
    ...state,
    panes: { ...state.panes, [paneId]: pane },
    layouts: { ...state.layouts, [input.slot]: nextLayout },
    active: { ...state.active, [input.slot]: paneId },
  });
  return { ok: true, paneId };
}

export function closePane(paneId: string): void {
  const pane = state.panes[paneId];
  if (!pane) return;
  const panes = { ...state.panes };
  delete panes[paneId];
  const layout = removePane(state.layouts[pane.slot] ?? ({ kind: 'pane', paneId } as LayoutNode), paneId);
  const active = { ...state.active };
  if (active[pane.slot] === paneId) {
    const rest = layout ? paneIdsOf(layout) : [];
    active[pane.slot] = rest[0] ?? null;
  }
  set({ ...state, panes, layouts: { ...state.layouts, [pane.slot]: layout }, active });
}

/** 按服务端实例快照对账（push 'webInstance' 帧，15s 指纹变化才推）：
 *  绑了会话的 pane，其实例已不在活清单（退出/daemon 重启换绑）→ 就地清掉，
 *  不留「实例已退出」死黑；实例换了 → 把 pane 指到新实例（不重开，保住布局位）。
 *  未建档实例的 pane（sessionId = instanceId）另算：实例绑上会话 → 改挂真会话；
 *  还没绑 → 留着，退场归 reconcileUnboundPanes。 */
export function reconcileWebInstances(bySession: Record<string, string>): void {
  for (const pane of Object.values(state.panes)) {
    if (!pane.sessionId) continue;
    const live = bySession[pane.sessionId];
    if (live === undefined) {
      if (pane.poppedOut) continue; // 弹出窗那边自己订阅同一帧清理
      const unbound = pane.sessionId === pane.instanceId;
      const sessionId = unbound
        ? Object.keys(bySession).find((sid) => bySession[sid] === pane.instanceId)
        : undefined;
      if (sessionId) {
        set({ ...state, panes: { ...state.panes, [pane.paneId]: { ...pane, sessionId } } });
        continue;
      }
      if (unbound) continue;
      closePane(pane.paneId);
    } else if (live !== pane.instanceId) {
      if (pane.poppedOut) rekeyTerminalPopupInstance(pane.instanceId, live);
      set({
        ...state,
        panes: { ...state.panes, [pane.paneId]: { ...pane, instanceId: live, exited: undefined } },
      });
    }
  }
}

/** 未建档实例的 pane（sessionId = instanceId）按活实例快照对账（push 'agentInstances'
 *  帧）：实例退场而始终没绑上会话 → 清掉。 */
export function reconcileUnboundPanes(liveIds: ReadonlySet<string>): void {
  for (const pane of Object.values(state.panes)) {
    if (pane.sessionId === pane.instanceId && !pane.poppedOut && !liveIds.has(pane.instanceId)) {
      closePane(pane.paneId);
    }
  }
}

/** 标记弹出到独立窗口（本窗留占位、卸 xterm）／清除标记（切回或持窗失联）。
 *  poppedWinId = pane-transfer 的 frameId（记录存在 = 持窗在）。 */
export function setPanePopped(paneId: string, poppedWinId: string | null): void {
  const pane = state.panes[paneId];
  if (!pane) return;
  if (poppedWinId !== null) {
    set({
      ...state,
      panes: {
        ...state.panes,
        [paneId]: { ...pane, poppedOut: true, poppedWinId: poppedWinId || undefined },
      },
    });
  } else if (pane.poppedOut) {
    set({ ...state, panes: { ...state.panes, [paneId]: { ...pane, poppedOut: false, poppedWinId: undefined } } });
  }
}

/** 弹出占位对账（主窗挂载时先跑一遍，之后随 storage / 框架页变更事件跑）：框架页记录
 *  没了或本 pane 的终端视图被摘（弹出窗收起）→ 恢复本地显示；框架页里点了关闭（X）→
 *  直接清 pane 账。 */
export function reconcilePoppedPanes(): void {
  for (const pane of Object.values(state.panes)) {
    if (!pane.poppedOut) continue;
    if (takeClosedFrameView(pane.instanceId)) {
      closePane(pane.paneId);
      continue;
    }
    const record = findTerminalPopupWindow(pane.instanceId);
    if (!record) {
      setPanePopped(pane.paneId, null);
    } else if (pane.poppedWinId !== record.windowId) {
      setPanePopped(pane.paneId, record.windowId);
    }
  }
}

/** 跨窗收进已退役（弹出 = 独立终端页，不进别窗 grid）——保留最小判据给入口。 */
export function paneOfInstance(instanceId: string): PaneRecord | null {
  return Object.values(state.panes).find((p) => p.instanceId === instanceId) ?? null;
}

/** 同窗内拖拽落点（新开场景走 openPane + appendInto，见下）。 */
export function movePane(dragPaneId: string, targetPaneId: string, side: DropSide): void {
  const drag = state.panes[dragPaneId];
  const target = state.panes[targetPaneId];
  if (!drag || !target || drag.slot !== target.slot) return;
  const layout = state.layouts[drag.slot];
  if (!layout) return;
  const next = placePane(layout, targetPaneId, dragPaneId, side);
  if (!next) return;
  set({ ...state, layouts: { ...state.layouts, [drag.slot]: next } });
}

/** 把已有 pane 换到指定 slot（面板 ↔ 弹层）。 */
export function setPaneSlot(paneId: string, slot: PaneSlot): void {
  const pane = state.panes[paneId];
  if (!pane || pane.slot === slot) return;
  if (Object.values(state.panes).filter((p) => p.slot === slot).length >= MAX_PANES) return;
  movePaneBetweenSlots(paneId, slot);
}

function movePaneBetweenSlots(paneId: string, slot: PaneSlot): void {
  const pane = state.panes[paneId]!;
  const from = pane.slot;
  const fromLayout = removePane(state.layouts[from] ?? ({ kind: 'pane', paneId } as LayoutNode), paneId);
  const toLayout = state.layouts[slot];
  const nextTo = toLayout
    ? placePane(toLayout, paneIdsOf(toLayout).at(-1)!, null, 'right', paneId)
    : ({ kind: 'pane', paneId } as LayoutNode);
  if (!nextTo) return;
  const active = { ...state.active };
  const rest = fromLayout ? paneIdsOf(fromLayout) : [];
  if (active[from] === paneId) active[from] = rest[0] ?? null;
  active[slot] = paneId;
  set({
    panes: { ...state.panes, [paneId]: { ...pane, slot } },
    layouts: { ...state.layouts, [from]: fromLayout, [slot]: nextTo },
    active,
  });
}

/** 分隔条拖动：path/index 来自 layoutGeometry 的 sep。 */
export function adjustPaneWeights(slot: PaneSlot, path: number[], index: number, delta: number): void {
  const layout = state.layouts[slot];
  if (!layout) return;
  set({ ...state, layouts: { ...state.layouts, [slot]: adjustWeightsTree(layout, path, index, delta) } });
}

export function focusPane(paneId: string): void {
  const pane = state.panes[paneId];
  if (!pane) return;
  if (pane.minimized) {
    set({
      ...state,
      panes: { ...state.panes, [paneId]: { ...pane, minimized: false } },
      active: { ...state.active, [pane.slot]: paneId },
    });
    return;
  }
  if (state.active[pane.slot] === paneId) return;
  set({ ...state, active: { ...state.active, [pane.slot]: paneId } });
}

/** 最小化（「—」收起不关，用户裁决 2026-12-12 / 2026-12-15：只隐藏终端视图的按钮
 *  一律「—」，X 只表示关闭）：进程照跑。会话面板面账与布局位保留、终端视图不再渲染，
 *  恢复走 focusPane / openPane 的 duplicate 聚焦；全屏终端层只有终端、没有原位占位，
 *  pane 直接移出这一层（再看它走启动菜单 / 终端卡片列表）。 */
export function minimizePane(paneId: string): void {
  const pane = state.panes[paneId];
  if (!pane || pane.minimized) return;
  if (pane.slot === 'overlay') {
    closePane(paneId);
    return;
  }
  set({ ...state, panes: { ...state.panes, [paneId]: { ...pane, minimized: true } } });
}

/** 终端流报了终态（实例退出 / Host 已不报它）。全屏终端层的 pane 到此即移除——已退出
 *  的终端不再留在启动窗口里；「查看退出现场」打开的 pane 例外（它是来看退出输出的），
 *  与会话面板面的 pane 一样只记下 exited（此后 pane 头是 X = 关闭；退出现场：全屏层
 *  收起时清掉）。 */
export function paneStreamEnded(paneId: string): void {
  const pane = state.panes[paneId];
  if (!pane || pane.exited) return;
  if (pane.slot === 'overlay' && !pane.viewExit) {
    closePane(paneId);
    return;
  }
  set({ ...state, panes: { ...state.panes, [paneId]: { ...pane, exited: true } } });
}

/** 移除这个面上实例已退出的 pane（弹层收起时清场）。 */
export function closeExitedPanes(slot: PaneSlot): void {
  for (const pane of Object.values(state.panes)) {
    if (pane.slot === slot && pane.exited) closePane(pane.paneId);
  }
}

/** 会话面板（panel）与对话同区：切到别的会话时，不属于它的 pane 让位（detach，
 *  TUI 进程照跑——回来再点终端按钮即恢复）。恢复这条会话自己的 pane（有 = 聚焦，
 *  没有 = 调用方照常走 openPane）。 */
export function focusSessionPanes(sessionId: string): void {
  const mine: string[] = [];
  const others: string[] = [];
  for (const pane of Object.values(state.panes)) {
    if (pane.slot !== 'panel') continue;
    (pane.sessionId === sessionId || !pane.sessionId ? mine : others).push(pane.paneId);
  }
  // 存量 pane（无 sessionId）不赶：旧账无法归属，仍按窗口级保活
  if (others.length > 0) for (const paneId of others) closePane(paneId);
  const focus = mine[0];
  if (focus && state.active.panel !== focus) focusPane(focus);
}
