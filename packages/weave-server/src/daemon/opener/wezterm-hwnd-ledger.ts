import { getTerminalHwndLedgerPath } from '../../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../../db/json-ledger.js';
import { weztermCli, weztermGuiAlive, weztermGuiPidOf } from './wezterm-probe.js';
import { winListOwnedHwnds, winSetVisibilityByHwnd } from './win-raise.js';
import { normalizeDirKey, parseWeztermPanes } from './wezterm-panes.js';

/** spawn 差集认窗（win32 新窗）：pane → OS 窗口 HWND。标题认窗的病根是宿主 OSC
 *  持续改写窗口标题（spinner 前缀、会话名），认窗时对不上 = 自动隐藏时灵时不灵、
 *  角标隐藏小标时隐时现的真凶——差集在落子那一刻锁定 HWND，此后永不读标题。 */
const paneHwnds = new Map<string, number>();
/** mux window → OS 窗口 HWND（新窗记账时从 mux 枚举顺手登记 windowId；split 落进
 *  已有窗时按 windowId 命中窗级记账——同窗任一 pane 认过窗，整窗可用）。 */
const windowHwnds = new Map<string, number>();
/** cwd → 最近落子的 pane（自动隐藏的查询入口：三个 hide 调用点只有 cwd，/open
 *  的 openTerminal 不回 spawn 回执）。最新覆盖，超量裁旧。 */
const spawnedPaneByCwd = new Map<string, { socket: string; paneId: string; at: number }>();
const SPAWNED_CWD_MAX = 32;

/** 账面落盘（cache 档 JSON；记账即写、值没变不重写；失败静默——丢了退标题路径）。 */
let lastHwndLedgerJson = '';
function persistHwndLedger(): void {
  const next = JSON.stringify({
    paneHwnds: Object.fromEntries(paneHwnds),
    windowHwnds: Object.fromEntries(windowHwnds),
    spawnedPaneByCwd: Object.fromEntries(spawnedPaneByCwd),
  });
  if (next === lastHwndLedgerJson) return;
  lastHwndLedgerJson = next;
  writeJsonLedger(getTerminalHwndLedgerPath(), JSON.parse(next));
}

function loadHwndLedger(): void {
  const o = readJsonLedger<Record<string, unknown>>(getTerminalHwndLedgerPath());
  if (!o || typeof o !== 'object') return;
  const int = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
  if (o.paneHwnds && typeof o.paneHwnds === 'object') {
    for (const [k, v] of Object.entries(o.paneHwnds as Record<string, unknown>)) {
      if (int(v)) paneHwnds.set(k, v);
    }
  }
  if (o.windowHwnds && typeof o.windowHwnds === 'object') {
    for (const [k, v] of Object.entries(o.windowHwnds as Record<string, unknown>)) {
      if (int(v)) windowHwnds.set(k, v);
    }
  }
  if (o.spawnedPaneByCwd && typeof o.spawnedPaneByCwd === 'object') {
    for (const [k, v] of Object.entries(o.spawnedPaneByCwd as Record<string, unknown>)) {
      const e = v as { socket?: unknown; paneId?: unknown; at?: unknown } | null;
      if (e && typeof e.socket === 'string' && typeof e.paneId === 'string' && typeof e.at === 'number') {
        spawnedPaneByCwd.set(k, { socket: e.socket, paneId: e.paneId, at: e.at });
      }
    }
  }
}
loadHwndLedger();

export function ownedHwndSnapshot(socket: string): Promise<number[]> {
  const guiPid = weztermGuiPidOf(socket);
  if (guiPid === null) return Promise.resolve([]);
  return winListOwnedHwnds(guiPid).catch(() => []);
}

function trimPaneHwnds(): void {
  if (paneHwnds.size > 128) {
    const first = paneHwnds.keys().next().value;
    if (first !== undefined) paneHwnds.delete(first);
  }
  if (windowHwnds.size > 128) {
    const first = windowHwnds.keys().next().value;
    if (first !== undefined) windowHwnds.delete(first);
  }
}

/** 摘除已死 GUI 实例的账（key 前缀 = socket 路径）。 */
function pruneHwndsOf(socketPath: string): void {
  const prefix = `${socketPath}|`;
  for (const k of [...paneHwnds.keys()]) if (k.startsWith(prefix)) paneHwnds.delete(k);
  for (const k of [...windowHwnds.keys()]) if (k.startsWith(prefix)) windowHwnds.delete(k);
  for (const [k, v] of [...spawnedPaneByCwd.entries()]) {
    if (normalizeDirKey(v.socket, process.platform) === normalizeDirKey(socketPath, process.platform)) {
      spawnedPaneByCwd.delete(k);
    }
  }
}

/** ledger 里 socket 已死（GUI 进程没了）的条目整批摘除；脏了才回写。 */
async function pruneDeadHwndEntries(): Promise<void> {
  if (process.platform !== 'win32') return;
  const sockets = new Set<string>();
  for (const v of spawnedPaneByCwd.values()) sockets.add(v.socket);
  for (const k of paneHwnds.keys()) sockets.add(k.split('|')[0]!);
  for (const k of windowHwnds.keys()) sockets.add(k.split('|')[0]!);
  let dirty = false;
  for (const socket of sockets) {
    const pid = weztermGuiPidOf(socket);
    if (pid === null || (await weztermGuiAlive(pid))) continue;
    pruneHwndsOf(socket);
    dirty = true;
  }
  if (dirty) persistHwndLedger();
}

export function noteSpawnedPane(
  socket: string,
  paneId: string,
  dir: string,
  hwndBefore: readonly number[] | null,
): void {
  const key = normalizeDirKey(dir, process.platform);
  if (key) {
    spawnedPaneByCwd.set(key, { socket, paneId, at: Date.now() });
    if (spawnedPaneByCwd.size > SPAWNED_CWD_MAX) {
      const oldest = [...spawnedPaneByCwd.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) spawnedPaneByCwd.delete(oldest[0]);
    }
    persistHwndLedger();
    // 死账顺手清（实测坑：GUI 重启后 ledger 还指着死实例——自动隐藏按死 key 等
    // HWND 空等 8s，再退标题认窗打空，表现「设置过却没藏」）。落新账这一拍按
    // gui-sock-<pid> 文件名探 GUI 进程，死了的条目整批摘除。
    void pruneDeadHwndEntries();
  }
  if (hwndBefore === null || hwndBefore.length === 0) return; // 非 win32 / split（不开新窗）/ 快照失败不认窗
  void (async () => {
    try {
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const guiPid = weztermGuiPidOf(socket);
        if (guiPid === null) continue;
        const added = (await winListOwnedHwnds(guiPid)).filter((h) => !hwndBefore.includes(h));
        if (added.length === 1) {
          paneHwnds.set(`${socket}|${paneId}`, added[0]!);
          // 窗级记账：split 到这扇窗的后续 pane 直接命中（split 自己无差集可用）
          const listed = await weztermCli(['cli', 'list', '--format', 'json'], socket);
          const panes = parseWeztermPanes(listed?.ok ? listed.out : null);
          const windowId = panes.find((p) => String(p.paneId) === paneId)?.windowId;
          if (windowId !== undefined) windowHwnds.set(`${socket}|w${windowId}`, added[0]!);
          trimPaneHwnds();
          persistHwndLedger();
          return;
        }
        if (added.length > 1) return; // 歧义（用户同拍手开窗）不猜，退标题路径
      }
    } catch {
      // 认不出就退标题路径，尽力而为
    }
  })();
}

/** split 落子（复用窗）：新 pane 无差集（窗已存在），窗的 HWND 从窗级记账继承。 */
export function noteSplitPane(socket: string, paneId: string): void {
  void (async () => {
    try {
      const listed = await weztermCli(['cli', 'list', '--format', 'json'], socket);
      const panes = parseWeztermPanes(listed?.ok ? listed.out : null);
      const windowId = panes.find((p) => String(p.paneId) === paneId)?.windowId;
      if (windowId === undefined) return;
      const hwnd = windowHwnds.get(`${socket}|w${windowId}`);
      if (hwnd !== undefined) {
        paneHwnds.set(`${socket}|${paneId}`, hwnd);
        trimPaneHwnds();
        persistHwndLedger();
      }
    } catch {
      // 继承不到就退标题路径
    }
  })();
}

/**
 * 自动隐藏的精确通道：按 cwd 找最近落子的 pane，用 spawn 差集认出的 HWND 直打
 * SW_HIDE——不枚举、不读标题、不受 cwd 上报延迟与 OSC 改写影响。返回 true =
 * 已藏掉（调用方到此为止）；false = 无精确通道（复用窗 / 认窗未成 / 非 wezterm
 * 落子），调用方退标题认窗的旧路径。轮询上限盖过认窗的差集窗口。
 */
export async function hideSpawnedWeztermWindow(dir: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const key = normalizeDirKey(dir, process.platform);
  const spawned = key ? spawnedPaneByCwd.get(key) : undefined;
  if (!spawned) return false;
  const deadline = Date.now() + 8_000;
  for (;;) {
    const hwnd = paneHwnds.get(`${spawned.socket}|${spawned.paneId}`);
    if (hwnd !== undefined) {
      await winSetVisibilityByHwnd(hwnd, 'hide');
      return true;
    }
    // 落子实例已死（账是上一次会话的残留）：等不来 HWND，立即短路退标题路径，
    // 不空等 8s。
    const pid = weztermGuiPidOf(spawned.socket);
    if (pid !== null && !(await weztermGuiAlive(pid))) {
      spawnedPaneByCwd.delete(key!);
      persistHwndLedger();
      return false;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}
