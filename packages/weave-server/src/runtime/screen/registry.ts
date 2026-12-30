import { connect } from 'node:net';
import type { WeaveServerDeps } from '../../daemon/server.js';
import { readLaunchFile } from '../../launch/store.js';
import { findBrowser } from './capabilities.js';
import { BrowserCapture } from './browser-capture.js';
import { DesktopCapture, type WindowInfo } from './desktop-capture.js';
import { sidecarBinaryPath } from './binary.js';
import { previewSettingsFor } from './settings.js';
import { setScreenTargetHealth } from './lifecycle.js';
import { targetKeyOf, type CaptureStatus, type ScreenCapture, type ScreenSource, type ScreenTargetSpec } from './types.js';

/**
 * 采集进程的账：一实例一个 capture，观察端按连接计。无观察者 5s 后停流、60s
 * 后杀进程；实例停止即断流。帧按观察端 ack 背压，只留最新一帧。源按条目派生：
 * 有 previewUrl = 浏览器源；没有 = 桌面源（实例进程的窗口）。
 */

export interface ScreenViewer {
  id: string;
  /** 返回 false = 本端积压，改走 latest 覆盖。 */
  sendFrame: (jpeg: Buffer) => boolean;
  sendStatus: (status: CaptureStatus, detail?: string) => void;
  /** 桌面源的窗口候选（定位歧义时的重选入口）。 */
  sendWindows?: (windows: WindowInfo[]) => void;
  /** 自动降档后的当前档位（链路差时下发，UI 如实显示）。 */
  sendTier?: (tier: { maxWidth: number; fps: number }) => void;
}

interface ViewerState {
  viewer: ScreenViewer;
  pending: boolean;
  latest: Buffer | null;
}

interface CaptureEntry {
  key: string;
  projectId: number;
  instanceId: string;
  healthKey: string;
  source: ScreenSource;
  capture: ScreenCapture;
  settings: { maxWidth: number; quality: number; fps: number };
  viewers: Map<string, ViewerState>;
  status: CaptureStatus;
  failureDetail: string | null;
  pauseTimer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
  tickTimer: NodeJS.Timeout | null;
  /** 链路自适应：手动改过档位就停自动；丢帧率超阈值降档、恢复后回升。 */
  manual: boolean;
  tier: { maxWidth: number; fps: number } | null;
  drops: number;
  delivered: number;
  adaptTimer: NodeJS.Timeout | null;
}

export type ScreenRegistryDeps = Pick<WeaveServerDeps, 'projects' | 'agentInstances'>;

const entries = new Map<string, CaptureEntry>();

const PAUSE_MS = 5_000;
const KILL_MS = 60_000;
const MAX_CAPTURES = 8;
const MAX_VIEWERS_PER_CAPTURE = 4;
const ADAPT_MS = 5_000;
/** 丢帧率高于它降档、低于它回升（手动改过档位则不动）。 */
const DROP_DOWN = 0.3;
const DROP_UP = 0.05;

function keyOf(projectId: number, key: string): string {
  return `${projectId}:${key}`;
}

function clearEntryTimers(entry: CaptureEntry): void {
  if (entry.pauseTimer) {
    clearTimeout(entry.pauseTimer);
    entry.pauseTimer = null;
  }
  if (entry.killTimer) {
    clearTimeout(entry.killTimer);
    entry.killTimer = null;
  }
  if (entry.tickTimer) {
    clearInterval(entry.tickTimer);
    entry.tickTimer = null;
  }
  if (entry.adaptTimer) {
    clearInterval(entry.adaptTimer);
    entry.adaptTimer = null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function portReachable(port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export class ScreenError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** 连上观察端（必要时起采集）。返回当前状态供首帧前渲染。 */
export async function attachViewer(
  deps: ScreenRegistryDeps,
  projectId: number,
  key: string,
  spec: ScreenTargetSpec,
  viewer: ScreenViewer,
): Promise<{ status: CaptureStatus }> {
  let entry: CaptureEntry;
  try {
    entry = await ensureEntry(deps, projectId, key, spec);
  } catch (e) {
    if (!(e instanceof ScreenError && (e.status === 429 || e.status === 404))) {
      setScreenTargetHealth(key, 'unavailable', e instanceof Error ? e.message : 'capture failed');
    }
    throw e;
  }
  if (entry.viewers.size >= MAX_VIEWERS_PER_CAPTURE) {
    throw new ScreenError(429, 'too many viewers on this instance');
  }
  if (entry.status === 'failed' || entry.status === 'closed') {
    entries.delete(entry.key);
    clearEntryTimers(entry);
    void entry.capture.destroy();
    throw new ScreenError(502, entry.failureDetail ?? 'capture failed');
  }
  if (entry.pauseTimer) {
    clearTimeout(entry.pauseTimer);
    entry.pauseTimer = null;
  }
  if (entry.killTimer) {
    clearTimeout(entry.killTimer);
    entry.killTimer = null;
  }
  entry.viewers.set(viewer.id, { viewer, pending: false, latest: null });
  // 恒 resume：无观察者时采集被 pause，而 pause 不改 status（仍是 streaming），
  // 只按 status 判会让重新接上的观察端一帧都收不到。resume 自身幂等。
  void entry.capture.resume();
  return { status: entry.status };
}

export function detachViewer(projectId: number, key: string, viewerId: string): void {
  const entry = entries.get(keyOf(projectId, key));
  if (!entry) return;
  entry.viewers.delete(viewerId);
  if (entry.viewers.size > 0) return;
  if (entry.pauseTimer) {
    clearTimeout(entry.pauseTimer);
    entry.pauseTimer = null;
  }
  if (entry.killTimer) {
    clearTimeout(entry.killTimer);
    entry.killTimer = null;
  }
  entry.pauseTimer = setTimeout(() => {
    entry.pauseTimer = null;
    if (entry.viewers.size === 0) void entry.capture.pause();
  }, PAUSE_MS);
  entry.killTimer = setTimeout(() => {
    entry.killTimer = null;
    if (entry.viewers.size === 0) {
      entries.delete(entry.key);
      clearEntryTimers(entry);
      void entry.capture.destroy();
    }
  }, KILL_MS);
}

/** 采集实例与生效档位（WebRTC 信令路用；须先 attachViewer）。 */
export function captureFor(
  projectId: number,
  key: string,
): { capture: ScreenCapture; source: ScreenSource; settings: { maxWidth: number; quality: number; fps: number } } | null {
  const entry = entries.get(keyOf(projectId, key));
  return entry ? { capture: entry.capture, source: entry.source, settings: entry.settings } : null;
}

export function ackViewer(projectId: number, key: string, viewerId: string): void {
  const entry = entries.get(keyOf(projectId, key));
  const state = entry?.viewers.get(viewerId);
  if (!entry || !state) return;
  state.pending = false;
  if (state.latest) {
    const frame = state.latest;
    state.latest = null;
    state.pending = state.viewer.sendFrame(frame);
  }
}

/** 桌面源：可重选的窗口清单。 */
export async function listCaptureWindows(projectId: number, key: string): Promise<WindowInfo[]> {
  const entry = entries.get(keyOf(projectId, key));
  if (!entry) throw new ScreenError(404, 'No active capture');
  if (!(entry.capture instanceof DesktopCapture)) throw new ScreenError(409, 'Not a desktop capture');
  return entry.capture.listWindows();
}

/** 桌面源：换窗口重开采集。 */
export async function selectCaptureWindow(projectId: number, key: string, windowId: number): Promise<void> {
  const entry = entries.get(keyOf(projectId, key));
  if (!entry) throw new ScreenError(404, 'No active capture');
  if (!(entry.capture instanceof DesktopCapture)) throw new ScreenError(409, 'Not a desktop capture');
  await entry.capture.selectWindow(windowId);
}

export async function setCaptureConfig(
  projectId: number,
  key: string,
  patch: { maxWidth?: number; quality?: number; fps?: number },
  auto = false,
): Promise<void> {
  const entry = entries.get(keyOf(projectId, key));
  if (!entry) throw new ScreenError(404, 'No active capture');
  if (auto) {
    // 回「默认」：交还自动档，档位回到设置值。
    entry.manual = false;
    entry.tier = null;
    await entry.capture.setConfig(entry.settings);
    return;
  }
  entry.manual = true;
  entry.tier = null;
  await entry.capture.setConfig(patch);
}

/** 实例停止/删除时调用：立即断流并杀进程。 */
export function dropInstance(projectId: number, instanceId: string): void {
  const entry = entries.get(keyOf(projectId, instanceId));
  if (!entry) return;
  entries.delete(entry.key);
  clearEntryTimers(entry);
  for (const state of entry.viewers.values()) state.viewer.sendStatus('closed', 'instance stopped');
  void entry.capture.destroy();
}

/** 窗口采集在本机可用（平台 + sidecar 二进制都在）。 */
function desktopReady(): boolean {
  return (
    (process.platform === 'win32' || process.platform === 'darwin' || Boolean(process.env.DISPLAY)) &&
    sidecarBinaryPath() !== null
  );
}

async function ensureEntry(
  deps: ScreenRegistryDeps,
  projectId: number,
  targetKey: string,
  spec: ScreenTargetSpec,
): Promise<CaptureEntry> {
  const key = keyOf(projectId, targetKey);
  const existing = entries.get(key);
  if (existing) return existing;
  if (entries.size >= MAX_CAPTURES) throw new ScreenError(429, 'too many active captures');

  const project = projectId > 0 ? deps.projects.getById(projectId) : undefined;
  if (projectId > 0 && !project) throw new ScreenError(404, 'Project not found');

  let source: ScreenSource;
  let browserPath: string | null = null;
  let url: string | null = null;
  let pid: number | null = null;
  let cdpPort: number | null = null;
  let sessionId: string | undefined;

  if (spec.kind === 'instance') {
    const row = deps.agentInstances?.get(spec.instanceId);
    if (!row || row.projectId !== projectId || !row.launchEntryId || !project) throw new ScreenError(404, 'Instance not found');
    if (!['created', 'starting', 'running', 'launched'].includes(row.status)) {
      throw new ScreenError(409, `Instance is ${row.status}`);
    }
    const entryDef = (await readLaunchFile(project.path)).entries.find((e) => e.id === row.launchEntryId);
    if (!entryDef) throw new ScreenError(409, 'Launch entry is gone');
    sessionId = row.harnessSessionId ?? undefined;
    if (entryDef.previewUrl) {
      source = 'browser';
      url = entryDef.previewUrl;
    } else {
      source = 'desktop';
      if (!desktopReady()) throw new ScreenError(501, 'Window capture is unavailable on this platform');
      if (!row.osPid) throw new ScreenError(409, 'Instance has no process to capture');
      if (!pidAlive(row.osPid)) throw new ScreenError(409, 'Instance process is not running');
      pid = row.osPid;
    }
  } else if (spec.kind === 'pid') {
    source = 'desktop';
    if (!desktopReady()) throw new ScreenError(501, 'Window capture is unavailable on this platform');
    if (!pidAlive(spec.pid)) throw new ScreenError(409, 'Target process is not running');
    pid = spec.pid;
  } else if (spec.kind === 'desktop') {
    source = 'desktop';
    if (!desktopReady()) throw new ScreenError(501, 'Window capture is unavailable on this platform');
    pid = 0;
  } else if (spec.kind === 'cdp') {
    source = 'cdp';
    if (!(await portReachable(spec.port))) throw new ScreenError(409, 'Debug port is not reachable');
    cdpPort = spec.port;
  } else {
    source = 'browser';
    url = spec.url;
  }

  if (source === 'browser') {
    // SSRF 面：只放 http(s)，浏览器自己解析 DNS；file:/data: 一律拒。
    const parsedUrl = (() => {
      try {
        return new URL(url!);
      } catch {
        return null;
      }
    })();
    if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
      throw new ScreenError(409, 'Preview URL must be http(s)');
    }
    browserPath = (await findBrowser())?.path ?? null;
    if (!browserPath) throw new ScreenError(501, 'No supported browser found');
  }

  const settings = await previewSettingsFor(project?.path ?? null, sessionId);
  const sourceSettings = source === 'desktop' ? settings.desktop : settings.browser;
  const entry: CaptureEntry = {
    key,
    projectId,
    instanceId: targetKey,
    healthKey: targetKeyOf(spec),
    source,
    capture: null as unknown as ScreenCapture,
    settings: { maxWidth: sourceSettings.maxWidth, quality: sourceSettings.quality, fps: sourceSettings.fps },
    viewers: new Map(),
    status: 'starting',
    failureDetail: null,
    pauseTimer: null,
    killTimer: null,
    tickTimer: null,
    manual: false,
    tier: null,
    drops: 0,
    delivered: 0,
    adaptTimer: null,
  };
  const onStatus = (status: CaptureStatus, detail?: string): void => {
    entry.status = status;
    if (status === 'failed' || status === 'closed') entry.failureDetail = detail ?? status;
    else if (status === 'starting' || status === 'streaming') entry.failureDetail = null;
    if (entry.instanceId === entry.healthKey) {
      if (status === 'failed' || status === 'closed' || status === 'stalled') {
        setScreenTargetHealth(entry.healthKey, 'unavailable', detail ?? status);
      } else {
        setScreenTargetHealth(entry.healthKey, 'ok');
      }
    }
    for (const state of entry.viewers.values()) state.viewer.sendStatus(status, detail);
    if (status === 'closed' || status === 'failed') {
      // 采集进程没了：摘账，下一次 attach 重建。
      entries.delete(key);
      clearEntryTimers(entry);
      void entry.capture.destroy();
    }
  };
  if (source === 'desktop') {
    const binary = sidecarBinaryPath();
    if (!binary) throw new ScreenError(501, 'Screen capture binary is missing');
    entry.capture = new DesktopCapture(
      binary,
      pid!,
      targetKey,
      entry.settings,
      (jpeg) => onFrame(entry, jpeg),
      onStatus,
      (windows) => {
        for (const state of entry.viewers.values()) state.viewer.sendWindows?.(windows);
      },
      spec.kind === 'desktop' ? spec.displayId : undefined,
      spec.kind === 'pid' ? spec.windowId : undefined,
    );
    entry.tickTimer = setInterval(() => {
      const capture = entry.capture as DesktopCapture;
      capture.checkTicks();
    }, 2_000);
    entry.tickTimer.unref();
  } else {
    entry.capture = new BrowserCapture(
      browserPath ?? '',
      url ?? '',
      entry.settings,
      (jpeg) => onFrame(entry, jpeg),
      onStatus,
      cdpPort ?? undefined,
    );
  }
  entry.adaptTimer = setInterval(() => adapt(entry), ADAPT_MS);
  entry.adaptTimer.unref();
  entries.set(key, entry);
  try {
    await entry.capture.start();
  } catch (e) {
    entries.delete(key);
    clearEntryTimers(entry);
    void entry.capture.destroy();
    throw new ScreenError(502, e instanceof Error ? e.message : 'capture failed to start');
  }
  return entry;
}

function onFrame(entry: CaptureEntry, jpeg: Buffer): void {
  for (const state of entry.viewers.values()) {
    if (state.pending) {
      if (state.latest) entry.drops += 1;
      state.latest = jpeg;
      continue;
    }
    entry.delivered += 1;
    state.pending = state.viewer.sendFrame(jpeg);
  }
}

/** 链路自适应：观察端跟不上就降宽度/帧率，恢复后回升；手动档位优先。 */
function adapt(entry: CaptureEntry): void {
  if (entry.manual || entry.viewers.size === 0 || entry.status !== 'streaming') {
    entry.drops = 0;
    entry.delivered = 0;
    return;
  }
  const total = entry.drops + entry.delivered;
  const ratio = total === 0 ? 0 : entry.drops / total;
  entry.drops = 0;
  entry.delivered = 0;
  if (total < 5) return;
  const current = entry.tier ?? { maxWidth: entry.settings.maxWidth, fps: entry.settings.fps };
  let next: { maxWidth: number; fps: number };
  if (ratio > DROP_DOWN) {
    next = { maxWidth: Math.max(640, Math.round(current.maxWidth * 0.75)), fps: Math.max(5, current.fps - 5) };
  } else if (ratio < DROP_UP && current.maxWidth < entry.settings.maxWidth) {
    next = { maxWidth: Math.min(entry.settings.maxWidth, Math.round(current.maxWidth * 1.34)), fps: Math.min(entry.settings.fps, current.fps + 5) };
  } else {
    return;
  }
  if (next.maxWidth === current.maxWidth && next.fps === current.fps) return;
  entry.tier = next;
  void entry.capture.setConfig(next);
  for (const state of entry.viewers.values()) state.viewer.sendTier?.(next);
}
