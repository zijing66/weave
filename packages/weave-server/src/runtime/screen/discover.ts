import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WeaveServerDeps } from '../../daemon/server.js';
import { RUNTIME_INSTANCE_ENV } from '@weavecode/core';
import { combinedInstancesOf } from '../../daemon/liveness.js';
import { toolPreviewFor } from '../../daemon/tool-previews.js';
import type { NormalizedHookPayload } from '../../hooks/types.js';
import { findBrowser } from './capabilities.js';
import { sidecarBinaryPath } from './binary.js';

/**
 * 发现可预览目标：全机 CDP 浏览器，以及会话/实例进程树下的可见窗口与本机 web 服务。
 * 选择器打开期间由 PreviewTargetsRefresher 反复现扫（进程表 + 端口表各一次），关掉即停。
 */

export type ScreenDiscoverDeps = Pick<
  WeaveServerDeps,
  'projects' | 'agentInstances' | 'hookSessions' | 'hookEvents'
> & {
  messageDeliverer?: { paneEnvOf(sessionId: string): Record<string, string> | undefined };
};

/** 脱离进程树的 CDP 浏览器归属窗口：预览类工具调用时刻前后多久内启动归该会话。 */
const PREVIEW_CLAIM_LOOKBACK_MS = 2 * 60_000;
const PREVIEW_CLAIM_LOOKAHEAD_MS = 60_000;
const PREVIEW_SINCE_CLAIM_MS = 10 * 60_000;

/** 浏览器进程启动时刻附近，该会话有没有预览类工具调用（含结果文本认出 playwright）。 */
function claimedByPreviewTool(
  deps: ScreenDiscoverDeps,
  sessionId: string,
  startedAt: number | undefined,
): boolean {
  if (startedAt === undefined || !deps.hookEvents) return false;
  const rows = deps.hookEvents.listToolEventsBetween(
    sessionId,
    new Date(startedAt - PREVIEW_CLAIM_LOOKBACK_MS).toISOString(),
    new Date(startedAt + PREVIEW_CLAIM_LOOKAHEAD_MS).toISOString(),
  );
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload) as NormalizedHookPayload;
      if (toolPreviewFor(row.source, payload)?.opensPreview === true) return true;
    } catch {
      // 坏载荷跳过
    }
  }
  return false;
}

const run = promisify(execFile);

export interface PreviewCandidate {
  kind: 'cdp' | 'pid' | 'url' | 'desktop';
  /** 目标串（`cdp:<port>` / `pid:<pid>:<windowId>` / `url:<url>` / `desktop:<displayId>`，传输时整串再编码）。 */
  key: string;
  label: string;
  pid?: number;
  windowId?: number;
  port?: number;
  url?: string;
  displayId?: number;
  /** 轻量探测结果；缺省视为可用。 */
  status?: 'ok' | 'unavailable';
  reason?: string;
  /** 窗口当前最小化；点击预览时由采集器恢复。 */
  minimized?: boolean;
  /** weave = 会话/实例进程树内；external = 全机其他窗口/进程。 */
  origin?: 'weave' | 'external';
  /** 进程启动时刻（epoch ms；CDP 浏览器用于按预览工具窗口认领脱离进程树的子进程）。 */
  startedAt?: number;
}

interface ProcRow {
  pid: number;
  ppid: number;
  command: string;
  startedAt?: number;
}

/** 浏览器开发者工具窗口不是可预览目标（控制台窗口，且常抓不到帧）。 */
function isDevtoolsWindow(title: string | undefined): boolean {
  const t = (title ?? '').trim();
  return /^DevTools\b/i.test(t) || /^Developer Tools\b/i.test(t);
}

function desktopReady(): boolean {
  return (
    (process.platform === 'win32' || process.platform === 'darwin' || Boolean(process.env.DISPLAY)) &&
    sidecarBinaryPath() !== null
  );
}

/** 进程表（含命令行）：win32 走 CIM，其余走 ps。 */
async function listProcesses(): Promise<ProcRow[]> {
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,@{n='StartedAtMs';e={ if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 } }} | ConvertTo-Json -Compress",
    ], { maxBuffer: 32 * 1024 * 1024, timeout: 15_000 });
    const raw = JSON.parse(stdout || '[]') as
      | { ProcessId?: number; ParentProcessId?: number; CommandLine?: string | null; StartedAtMs?: number }
      | Array<{ ProcessId?: number; ParentProcessId?: number; CommandLine?: string | null; StartedAtMs?: number }>;
    return (Array.isArray(raw) ? raw : [raw])
      .filter((r) => typeof r.ProcessId === 'number')
      .map((r) => ({
        pid: r.ProcessId!,
        ppid: r.ParentProcessId ?? 0,
        command: r.CommandLine ?? '',
        ...(typeof r.StartedAtMs === 'number' && r.StartedAtMs > 0 ? { startedAt: r.StartedAtMs } : {}),
      }));
  }
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,lstart=,command='], { maxBuffer: 32 * 1024 * 1024, timeout: 15_000 });
  const rows: ProcRow[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const startedAt = Date.parse(m[3] ?? '');
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      command: m[4] ?? '',
      ...(Number.isFinite(startedAt) ? { startedAt } : {}),
    });
  }
  return rows;
}

function descendants(rows: ProcRow[], roots: readonly number[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const out = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (out.has(pid)) continue;
    out.add(pid);
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  return out;
}

/** 活根进程：实例 os_pid + 活会话实例 pid（不给 projectId = 全机）。 */
async function rootPids(deps: ScreenDiscoverDeps, projectId?: number): Promise<number[]> {
  const roots = new Set<number>();
  const projects =
    projectId === undefined
      ? deps.projects.list()
      : [deps.projects.getById(projectId)].filter((p): p is NonNullable<typeof p> => p !== undefined);
  for (const project of projects) {
    for (const row of deps.agentInstances?.listByProject(project.id) ?? []) {
      if (row.osPid && ['created', 'starting', 'running', 'launched'].includes(row.status)) roots.add(row.osPid);
    }
  }
  const live = combinedInstancesOf();
  if (projectId === undefined) {
    for (const pids of live.values()) for (const pid of pids) roots.add(pid);
    return [...roots];
  }
  const sessions = deps.hookSessions?.list(projectId) ?? [];
  for (const s of sessions) {
    for (const pid of live.get(s.sessionId) ?? []) roots.add(pid);
  }
  return [...roots];
}

/** 单个会话的活根进程：harness 实例登记 + 该会话的 Runtime Host 实例。 */
function sessionRootPids(deps: ScreenDiscoverDeps, sessionId: string): number[] {
  const roots = new Set<number>();
  for (const pid of combinedInstancesOf().get(sessionId) ?? []) roots.add(pid);
  for (const row of deps.agentInstances?.liveBySession(sessionId) ?? []) {
    if (row.osPid) roots.add(row.osPid);
  }
  const direct = deps.agentInstances?.get(sessionId);
  if (direct?.osPid && ['created', 'starting', 'running', 'launched'].includes(direct.status)) {
    roots.add(direct.osPid);
  }
  const envInstanceId = deps.messageDeliverer?.paneEnvOf(sessionId)?.[RUNTIME_INSTANCE_ENV];
  const envInstance = envInstanceId ? deps.agentInstances?.get(envInstanceId) : null;
  if (
    envInstance?.osPid &&
    ['created', 'starting', 'running', 'launched'].includes(envInstance.status)
  ) {
    roots.add(envInstance.osPid);
  }
  return [...roots];
}

/** 监听端口 → pid（只回回环地址）。 */
async function listeningPorts(): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  try {
    if (process.platform === 'win32') {
      const { stdout } = await run('netstat.exe', ['-ano', '-p', 'tcp'], { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
      for (const line of stdout.split('\n')) {
        const m = /^\s*TCP\s+(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
        if (m) out.set(Number(m[2]), Number(m[3]));
      }
    } else if (process.platform === 'darwin') {
      const { stdout } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
      let pid = 0;
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('n') && pid) {
          const m = /:(?:127\.0\.0\.1|0\.0\.0\.0|\*|\[::1\]|\[::\]):(\d+)$/.exec(line.slice(1));
          if (m) out.set(Number(m[1]), pid);
        }
      }
    } else {
      const { stdout } = await run('ss', ['-ltnp'], { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
      for (const line of stdout.split('\n')) {
        const m = /(?:127\.0\.0\.1|0\.0\.0\.0|\*|\[::1\]|\[::\]):(\d+).*pid=(\d+)/.exec(line);
        if (m) out.set(Number(m[1]), Number(m[2]));
      }
    }
  } catch {
    // 端口表拿不到：只给 CDP/窗口候选
  }
  return out;
}

/** 浏览器调试口：命令行里的端口，`=0` 时读 user-data-dir 的 DevToolsActivePort。 */
async function cdpPortOf(command: string): Promise<number | null> {
  const m = /--remote-debugging-port=(\d+)/.exec(command);
  if (!m) return null;
  const port = Number(m[1]);
  if (port > 0) return port;
  const dir = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(command);
  const profile = dir?.[1] ?? dir?.[2];
  if (!profile) return null;
  try {
    const text = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8');
    const first = Number(text.split('\n')[0]);
    return Number.isInteger(first) && first > 0 ? first : null;
  } catch {
    return null;
  }
}

function getJson(url: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (body.length < 1024 * 1024) body += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('bad json'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** 该调试口当前页面的标题（取最近一个非内部页）；reachable=false 表示端口没应答。 */
async function cdpProbe(port: number): Promise<{ reachable: boolean; label: string | null }> {
  try {
    const list = (await getJson(`http://127.0.0.1:${port}/json/list`, 1_200)) as Array<{
      type?: string;
      url?: string;
      title?: string;
    }>;
    const page = list.find(
      (t) =>
        t.type === 'page' &&
        t.url &&
        !t.url.startsWith('edge://') &&
        !t.url.startsWith('chrome://') &&
        !t.url.startsWith('devtools://') &&
        !isDevtoolsWindow(t.title),
    );
    return { reachable: true, label: page ? page.title || page.url || null : null };
  } catch {
    return { reachable: false, label: null };
  }
}

/** 端口是不是能打开的页面服务：400/404/405/5xx 是内部接口口，不算。 */
function isHttpPort(port: number): Promise<boolean> {
  const probe = (mod: typeof http | typeof https, secure: boolean): Promise<boolean> =>
    new Promise((resolve) => {
      const req = mod.get(
        `http${secure ? 's' : ''}://127.0.0.1:${port}/`,
        secure ? { timeout: 800, rejectUnauthorized: false } : { timeout: 800 },
        (res) => {
          res.resume();
          const status = res.statusCode ?? 0;
          resolve(status > 0 && (status < 400 || status === 401 || status === 403));
        },
      );
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
    });
  return probe(http, false).then((ok) => ok || probe(https, true));
}

interface WindowRow {
  id: number;
  title: string;
  pid: number;
  minimized?: boolean;
  capturable?: boolean;
}

interface DisplayRow {
  id: number;
  title: string;
  primary?: boolean;
}

interface SidecarListResult {
  windows: WindowRow[];
  displays: DisplayRow[];
}

/** 全机可见窗口与显示器（含非 weave 进程树；老 sidecar 只认 roots，降级为只列进程树内窗口）。 */
async function allWindows(roots: readonly number[]): Promise<SidecarListResult> {
  const binary = sidecarBinaryPath();
  if (!binary) return { windows: [], displays: [] };
  const { spawn } = await import('node:child_process');
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const found = new Map<number, WindowRow>();
  let buffer = Buffer.alloc(0);
  type RawWindow = { id: number; title?: string; pid?: number; minimized?: boolean; capturable?: boolean };
  type RawDisplay = { id?: number; title?: string; primary?: boolean };
  let pending: ((result: { windows: RawWindow[]; displays: RawDisplay[] }) => void) | null = null;
  child.stdout.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5) {
      const len = buffer.readUInt32LE(0);
      if (buffer.length < 5 + len) break;
      const kind = buffer[4];
      const body = buffer.subarray(5, 5 + len);
      buffer = buffer.subarray(5 + len);
      if (kind !== 0) continue;
      try {
        const msg = JSON.parse(body.toString('utf8')) as {
          type?: string;
          windows?: RawWindow[];
          displays?: RawDisplay[];
        };
        if (msg.type === 'windows') {
          const resolve = pending;
          pending = null;
          resolve?.({ windows: msg.windows ?? [], displays: msg.displays ?? [] });
        }
      } catch {
        // 忽略坏帧
      }
    }
  });
  const ask = (timeoutMs: number): Promise<{ windows: RawWindow[]; displays: RawDisplay[] } | null> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending = null;
        resolve(null);
      }, timeoutMs);
      pending = (result) => {
        clearTimeout(timer);
        resolve(result);
      };
      child.stdin.write(`${JSON.stringify({ type: 'windows', all: true, pids: [...roots], pid: roots[0] })}\n`);
    });
  const displays: DisplayRow[] = [];
  try {
    const result = await ask(12_000);
    for (const w of result?.windows ?? []) {
      if (typeof w.pid !== 'number' || !w.pid || isDevtoolsWindow(w.title)) continue;
      found.set(w.id, {
        id: w.id,
        title: w.title || `#${w.id}`,
        pid: w.pid,
        minimized: w.minimized === true,
        capturable: w.capturable !== false,
      });
    }
    for (const d of result?.displays ?? []) {
      if (typeof d.id !== 'number') continue;
      displays.push({ id: d.id, title: d.title || `Display ${d.id}`, primary: d.primary === true });
    }
  } finally {
    child.stdin.end();
    setTimeout(() => child.kill(), 300).unref();
  }
  return { windows: [...found.values()], displays };
}

export interface PreviewTargetScope {
  projectId?: number;
  sessionId?: string;
  /** 会话维度：还认领该时刻之后启动的脱离进程树 CDP（如 playwright-cli detached daemon）。 */
  since?: number;
}

/** 发现可预览的目标（CDP 优先，其次窗口，最后 web 端口）。不给 scope = 全机：
 *  CDP 浏览器全机扫（含 weave 之外起的），窗口全机列（外部窗口标 origin=external），端口仍只认进程树。
 *  sessionId = 只返回该会话进程树内/认领的目标（不桌面兜底）；
 *  带 since 时额外认领 since 之后启动的脱离进程树 CDP。 */
export async function discoverPreviewTargets(
  deps: ScreenDiscoverDeps,
  scope?: PreviewTargetScope,
): Promise<PreviewCandidate[]> {
  const sessionScoped = scope?.sessionId !== undefined;
  const sessionSince = sessionScoped && scope?.since !== undefined ? scope.since : undefined;
  const projectId = sessionScoped ? undefined : scope?.projectId;
  const roots = sessionScoped ? sessionRootPids(deps, scope!.sessionId!) : await rootPids(deps, projectId);
  const hostWide = !sessionScoped && projectId === undefined;
  if (roots.length === 0 && !hostWide && sessionSince === undefined) return [];
  // 三份现扫互不依赖：并行跑（进程表 ~2s、窗口枚举 ~3s、端口表 ~0.1s）。
  const [rows, ports, sidecar] = await Promise.all([
    listProcesses(),
    listeningPorts(),
    desktopReady() ? allWindows(roots) : Promise.resolve({ windows: [], displays: [] }),
  ]);
  const windows = sidecar.windows;
  const tree = descendants(rows, roots);
  const byPid = new Map(rows.map((r) => [r.pid, r]));

  const out: PreviewCandidate[] = [];
  const cdpPids = new Set<number>();
  const cdpScan = hostWide || sessionScoped ? rows.map((r) => r.pid) : [...tree];
  for (const pid of cdpScan) {
    const command = byPid.get(pid)?.command ?? '';
    if (!/--remote-debugging-port=/.test(command) || /weave-screen-/.test(command)) continue;
    const startedAt = byPid.get(pid)?.startedAt;
    if (sessionScoped && !tree.has(pid)) {
      const bySince =
        sessionSince !== undefined &&
        startedAt !== undefined &&
        startedAt >= sessionSince - 2_000 &&
        startedAt <= sessionSince + PREVIEW_SINCE_CLAIM_MS;
      if (!claimedByPreviewTool(deps, scope!.sessionId!, startedAt) && !bySince) continue;
    }
    const port = await cdpPortOf(command);
    if (!port || out.some((c) => c.port === port)) continue;
    const probe = await cdpProbe(port);
    if (probe.reachable && !probe.label) continue;
    cdpPids.add(pid);
    const origin = sessionScoped || tree.has(pid) ? 'weave' : 'external';
    if (!probe.reachable) {
      out.push({
        kind: 'cdp',
        key: `cdp:${port}`,
        label: `CDP :${port}`,
        pid,
        port,
        status: 'unavailable',
        reason: 'cdp-unreachable',
        origin,
        ...(startedAt !== undefined ? { startedAt } : {}),
      });
      continue;
    }
    out.push({
      kind: 'cdp',
      key: `cdp:${port}`,
      label: probe.label!,
      pid,
      port,
      origin,
      ...(startedAt !== undefined ? { startedAt } : {}),
    });
  }

  if (!sessionScoped && desktopReady()) {
    const displays = [...sidecar.displays].sort((a, b) => Number(b.primary === true) - Number(a.primary === true));
    if (displays.length > 0) {
      for (const d of displays) {
        out.push({
          kind: 'desktop',
          key: `desktop:${d.id}`,
          label: d.title,
          displayId: d.id,
        });
      }
    } else {
      out.push({ kind: 'desktop', key: 'desktop', label: 'Desktop' });
    }
  }

  const windowKeys = new Set<string>();
  const orderedWindows = [...windows]
    .filter((w) => !sessionScoped || tree.has(w.pid))
    .map((w) => ({ ...w, origin: tree.has(w.pid) ? ('weave' as const) : ('external' as const) }))
    .sort((a, b) => {
      if (a.origin !== b.origin) return a.origin === 'weave' ? -1 : 1;
      return Number(a.minimized === true) - Number(b.minimized === true);
    });
  for (const w of orderedWindows) {
    if (cdpPids.has(w.pid)) continue;
    const key = `pid:${w.pid}:${w.id}`;
    if (windowKeys.has(key)) continue;
    windowKeys.add(key);
    const startedAt = byPid.get(w.pid)?.startedAt;
    out.push({
      kind: 'pid',
      key,
      label: w.title,
      pid: w.pid,
      windowId: w.id,
      origin: w.origin,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(w.minimized
        ? { minimized: true }
        : w.capturable === false
          ? { status: 'unavailable' as const, reason: 'capture-unavailable' }
          : {}),
    });
  }

  const hasBrowser = (await findBrowser()) !== null;
  if (hasBrowser) {
    const candidates = [...ports].filter(
      ([port, pid]) => tree.has(pid) && !cdpPids.has(pid) && !out.some((c) => c.port === port),
    );
    const probed = await Promise.all(
      candidates.map(async ([port, pid]) => ((await isHttpPort(port)) ? { port, pid } : null)),
    );
    for (const hit of probed) {
      if (!hit) continue;
      const url = `http://127.0.0.1:${hit.port}/`;
      const startedAt = byPid.get(hit.pid)?.startedAt;
      out.push({
        kind: 'url',
        key: `url:${url}`,
        label: url,
        pid: hit.pid,
        port: hit.port,
        url,
        origin: 'weave',
        ...(startedAt !== undefined ? { startedAt } : {}),
      });
    }
  }
  return out;
}
