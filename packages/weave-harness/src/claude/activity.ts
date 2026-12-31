import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type {
  ActivityAgentRow,
  ActivityBackgroundSessionRow,
  ActivityCronRow,
  ActivityFactsCache,
  ActivityWorkflowPhase,
  ActivityWorkflowRow,
  ActivitySurface,
  ActivityTaskRow,
  NarrationText,
} from '../driver.js';
import { readNewLines, readTail, transcriptSize, type LineCursor } from '../shared/transcript-cursor.js';
import { assistantTextOf } from './narration.js';

/**
 * 会话活动（claude）：三类运行态的文件面事实——
 * - 子 agent：`<projects>/<slug>/<会话id>/subagents/agent-<id>.jsonl` + `.meta.json`
 *   （子 agent 目录挂在**去掉 .jsonl 的同名目录**下，不在转录文件旁边）。
 *   文件在 = 曾活过；running/completed 的分野归 server 的事件账（SubagentStop），
 *   账上缺时 server 用 `updatedAt` 静默期兜底。
 * - 任务清单：`~/.claude/tasks/<会话id>/<N>.json`。**易失**——任务收尾后宿主会
 *   清目录（2026-11-04 实测 4994bf90 整目录空），读不到时 server 从事件账兜底。
 * - 后台 shell：输出文件在 `<tmp>/claude/<cwdSlug>/<raw会话id>/tasks/<taskId>.output`。
 *   路径**只从盘上扫**——resume 后会话 id 会换（实测 84ac7ff3 的输出落在 6e3e6094
 *   目录下），由 id 拼路径必错；扫描目录本身就是白名单。
 */

const AGENT_FILE = /^agent-([A-Za-z0-9-]+)\.jsonl$/;
const TASK_FILE = /^\d+\.json$/;
const WORKFLOW_DIR = /^wf_[A-Za-z0-9-]+$/;

/** shell 输出文件定位：事件回执 outputPath 优先（仍须过白名单），否则扫 tmpdir/claude
 *  下各目录段找 `<目录段>/<会话id>/tasks/<taskId>.output`。白名单 = 文件必须落在
 *  tmpdir/claude 内且形如 `<...>/tasks/<taskId>.output`（不深扫别的会话目录——
 *  84 个目录段 / 886 个会话目录，同步扫一遍 ~1s）。 */
const shellOutputPathCache = new Map<string, { path: string | null; at: number }>();
const SHELL_PATH_NEG_TTL_MS = 10_000;

function rememberShellPath(key: string, path: string | null): void {
  shellOutputPathCache.delete(key);
  shellOutputPathCache.set(key, { path, at: Date.now() });
  if (shellOutputPathCache.size > 500) {
    const oldest = shellOutputPathCache.keys().next().value;
    if (oldest !== undefined) shellOutputPathCache.delete(oldest);
  }
}

function shellOutputFileOf(req: {
  taskId: string;
  sessionId: string;
  outputPath?: string | null;
}): string | null {
  const taskId = req.taskId;
  if (!/^[A-Za-z0-9-]+$/.test(taskId)) return null;
  const root = resolve(tmpdir(), 'claude');
  const valid = (path: string): string | null => {
    const resolved = resolve(path);
    if (!resolved.startsWith(root + sep)) return null;
    if (basename(resolved) !== `${taskId}.output`) return null;
    if (basename(dirname(resolved)) !== 'tasks') return null;
    try {
      return statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  };
  const cacheKey = `${req.sessionId}:${taskId}:${req.outputPath ?? ''}`;
  const cached = shellOutputPathCache.get(cacheKey);
  if (cached) {
    if (cached.path) {
      const hit = valid(cached.path);
      if (hit) return hit;
      shellOutputPathCache.delete(cacheKey);
    } else if (Date.now() - cached.at < SHELL_PATH_NEG_TTL_MS) {
      return null;
    }
  }
  if (req.outputPath) {
    const hit = valid(req.outputPath);
    if (hit) {
      rememberShellPath(cacheKey, hit);
      return hit;
    }
  }
  let slugs: string[];
  try {
    slugs = readdirSync(root);
  } catch {
    rememberShellPath(cacheKey, null);
    return null;
  }
  const safeDir = (name: string): boolean =>
    /^[A-Za-z0-9.-]+$/.test(name) && name !== '.' && name !== '..';
  if (/^[A-Za-z0-9-]+$/.test(req.sessionId)) {
    for (const slug of slugs) {
      if (!safeDir(slug)) continue;
      const hit = valid(join(root, slug, req.sessionId, 'tasks', `${taskId}.output`));
      if (hit) {
        rememberShellPath(cacheKey, hit);
        return hit;
      }
    }
  }
  rememberShellPath(cacheKey, null);
  return null;
}

interface AgentMeta {
  agentType?: unknown;
  description?: unknown;
  model?: unknown;
  pickedEffortModel?: unknown;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

const CACHE_NS = 'claude-activity-v1';
const AGENT_HEAD_SCAN_CHUNK = 256 * 1024;
const AGENT_HEAD_SCAN_LIMIT = 4 * 1024 * 1024;

class MapFactsCache implements ActivityFactsCache {
  private readonly map = new Map<string, unknown>();
  get(key: string): unknown {
    return this.map.get(key);
  }
  set(key: string, value: unknown): void {
    this.map.set(key, value);
    if (this.map.size > 5000) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
  delete(key: string): void {
    this.map.delete(key);
  }
}

const fallbackFactsCache = new MapFactsCache();
const cacheOf = (cache?: ActivityFactsCache): ActivityFactsCache => cache ?? fallbackFactsCache;

function statIdentityOf(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

function statSigOf(st: BigIntStats): string {
  return `${statIdentityOf(st)}:${st.size}:${st.mtimeNs}`;
}

function errnoOf(err: unknown): string {
  return (err as NodeJS.ErrnoException | undefined)?.code ?? '';
}

function isMissingErrno(code: string): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR';
}

type JsonRead<T> =
  | { ok: true; value: T; mtimeMs: number }
  | { ok: false; missing: boolean };

function readJsonCached<T>(
  cache: ActivityFactsCache,
  kind: string,
  file: string,
  parse: (raw: string) => T,
): JsonRead<T> {
  let st: BigIntStats;
  try {
    st = statSync(file, { bigint: true });
  } catch (err) {
    return { ok: false, missing: isMissingErrno(errnoOf(err)) };
  }
  const sig = statSigOf(st);
  const key = `${CACHE_NS}:${kind}:${file}`;
  const hit = cache.get(key) as { sig?: unknown; value?: unknown } | undefined;
  if (hit && hit.sig === sig && 'value' in hit) {
    return { ok: true, value: hit.value as T, mtimeMs: Number(st.mtimeMs) };
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, missing: isMissingErrno(errnoOf(err)) };
  }
  let value: T;
  try {
    value = parse(raw);
  } catch {
    return { ok: false, missing: false };
  }
  cache.set(key, { sig, value });
  return { ok: true, value, mtimeMs: Number(st.mtimeMs) };
}

interface AgentHeadState {
  identity: string;
  offset: number;
  eof: boolean;
  size: string;
  mtimeNs: string;
  timestamp: string | null;
  timestampDone: boolean;
  model: string | null;
  modelDone: boolean;
}

function isAgentHeadState(v: unknown): v is AgentHeadState {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<AgentHeadState>;
  return (
    typeof s.identity === 'string' &&
    typeof s.offset === 'number' &&
    typeof s.eof === 'boolean' &&
    typeof s.size === 'string' &&
    typeof s.mtimeNs === 'string' &&
    (s.timestamp === null || typeof s.timestamp === 'string') &&
    typeof s.timestampDone === 'boolean' &&
    (s.model === null || typeof s.model === 'string') &&
    typeof s.modelDone === 'boolean'
  );
}

interface AgentHeadFacts {
  startedAt: string | null;
  model: string | null;
  updatedAt: string | null;
}

function scanAgentLine(line: string, state: AgentHeadState): void {
  if (!line) return;
  const wantsTimestamp = !state.timestampDone && line.includes('"timestamp"');
  const wantsModel = !state.modelDone && line.includes('"type":"assistant"');
  if (!wantsTimestamp && !wantsModel) return;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (wantsTimestamp) {
    const ts = str(entry.timestamp);
    if (ts) {
      state.timestamp = ts;
      state.timestampDone = true;
    }
  }
  if (!state.modelDone && entry.type === 'assistant') {
    const msg = entry.message;
    const model = msg && typeof msg === 'object' ? str((msg as Record<string, unknown>).model) : null;
    if (model) {
      state.model = model;
      state.modelDone = true;
    }
  }
}

/** 子转录头事实：一次 open 内增量扫完整行，游标按文件身份/大小/时间落缓存；事实齐或到 EOF 即停。 */
function readAgentHead(file: string, cache: ActivityFactsCache): AgentHeadFacts {
  const key = `${CACHE_NS}:agent-head:${file}`;
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const st = fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    const identity = statIdentityOf(st);
    const mtimeNs = String(st.mtimeNs);
    const sizeStr = String(st.size);
    const updatedAt = new Date(Number(st.mtimeMs)).toISOString();
    const cached = cache.get(key);
    const prev = isAgentHeadState(cached) ? cached : null;
    const identitySame = prev?.identity === identity;
    let state: AgentHeadState;
    if (
      prev &&
      identitySame &&
      prev.offset <= size &&
      size >= Number(prev.size) &&
      !(size === Number(prev.size) && prev.mtimeNs !== mtimeNs)
    ) {
      state = prev;
    } else {
      state = {
        identity,
        offset: 0,
        eof: false,
        size: sizeStr,
        mtimeNs,
        timestamp: null,
        timestampDone: false,
        model: null,
        modelDone: false,
      };
    }
    if (state.timestampDone && state.modelDone) {
      if (state.size !== sizeStr || state.mtimeNs !== mtimeNs) {
        cache.set(key, { ...state, size: sizeStr, mtimeNs });
      }
      return { startedAt: state.timestamp, model: state.model, updatedAt };
    }
    if (prev && identitySame && prev.eof && prev.size === sizeStr && prev.mtimeNs === mtimeNs) {
      return { startedAt: prev.timestamp, model: prev.model, updatedAt };
    }
    let pos = state.offset;
    let scanned = 0;
    let carry: Buffer = Buffer.alloc(0);
    let hitLimit = false;
    while (pos < size && !(state.timestampDone && state.modelDone)) {
      if (scanned >= AGENT_HEAD_SCAN_LIMIT) {
        hitLimit = true;
        break;
      }
      const toRead = Math.min(AGENT_HEAD_SCAN_CHUNK, size - pos, AGENT_HEAD_SCAN_LIMIT - scanned);
      const buf = Buffer.allocUnsafe(toRead);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      scanned += n;
      const chunk = buf.subarray(0, n);
      const data: Buffer = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl < 0) break;
        scanAgentLine(data.subarray(start, nl).toString('utf8'), state);
        start = nl + 1;
        if (state.timestampDone && state.modelDone) break;
      }
      carry = data.subarray(start);
      if (state.timestampDone && state.modelDone) break;
    }
    const bothDone = state.timestampDone && state.modelDone;
    let nextOffset = pos;
    if (!bothDone && !hitLimit && pos >= size) {
      if (carry.length > 0) {
        const tailText = carry.toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(tailText);
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined) {
          scanAgentLine(tailText, state);
          nextOffset = size;
        } else {
          nextOffset = size - carry.length;
        }
      }
    } else if (!bothDone) {
      nextOffset = pos - carry.length;
    }
    state.offset = nextOffset;
    state.eof = bothDone || (!hitLimit && nextOffset >= size);
    state.size = sizeStr;
    state.mtimeNs = mtimeNs;
    cache.set(key, state);
    return { startedAt: state.timestamp, model: state.model, updatedAt };
  } catch {
    return { startedAt: null, model: null, updatedAt: null };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function tasksDirOf(sessionId: string): string | null {
  const home = homeDirOf();
  if (!home) return null;
  return join(home, '.claude', 'tasks', sessionId);
}

function readTasks(tasksDir: string, cache: ActivityFactsCache): ActivityTaskRow[] | null {
  let names: string[];
  try {
    names = readdirSync(tasksDir);
  } catch {
    return null; // 目录不存在 = 没有任务清单痕迹（与空目录同义：宿主清过）
  }
  const rows: ActivityTaskRow[] = [];
  for (const name of names) {
    if (!TASK_FILE.test(name)) continue;
    const res = readJsonCached<Record<string, unknown>>(cache, 'task-v1', join(tasksDir, name), (raw) =>
      JSON.parse(raw) as Record<string, unknown>,
    );
    if (!res.ok) continue;
    const j = res.value;
    const subject = str(j.subject);
    if (!subject) continue;
    rows.push({
      id: String(j.id ?? name.replace(/\.json$/, '')),
      subject,
      ...(str(j.activeForm) ? { activeForm: str(j.activeForm)! } : {}),
      status: str(j.status) ?? 'pending',
      blocks: Array.isArray(j.blocks) ? j.blocks.map(String) : [],
      blockedBy: Array.isArray(j.blockedBy) ? j.blockedBy.map(String) : [],
    });
  }
  return rows;
}

/** `~/.claude/jobs/<8hex>` 后台会话 state.json 的字段形状（未文档化内部格式，
 *  只取用到的键、其余防御性忽略——宿主自己都在做严格校验，字段随版本演进）。 */
interface JobState {
  state?: unknown;
  detail?: unknown;
  tempo?: unknown;
  inFlight?: { tasks?: unknown; queued?: unknown } | null;
  name?: unknown;
  sessionId?: unknown;
  cwd?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** durable 定时任务条目（`.claude/scheduled_tasks.json` 的 tasks[]，实测键形）。 */
interface DurableCron {
  id?: unknown;
  cron?: unknown;
  prompt?: unknown;
  recurring?: unknown;
  createdBySessionId?: unknown;
}

const JOB_DIR = /^[0-9a-f]{8}$/;
/** 活跃态兜底失效窗：宿主异常退出会把 state 留在 working/idle，超过一天没写就当已停。 */
const BG_SESSION_STALE_MS = 24 * 60 * 60 * 1000;

/** 后台会话目录（`~/.claude/jobs`）的指纹：逐 job state.json 的 size/mtime（父目录 mtime 抓不到原地改写）。 */
function jobsStamp(): string {
  const home = homeDirOf();
  if (!home) return '';
  const dir = join(home, '.claude', 'jobs');
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return '';
  }
  return names
    .map((name) => {
      if (!JOB_DIR.test(name)) return '';
      try {
        const st = statSync(join(dir, name, 'state.json'), { bigint: true });
        return `${name}:${st.size}:${st.mtimeNs}`;
      } catch {
        return `${name}:missing`;
      }
    })
    .filter(Boolean)
    .join('|');
}

/** 主目录解析（tasks 目录与 jobs 目录共用；win32 = USERPROFILE）。 */
function homeDirOf(): string | null {
  return process.platform === 'win32' ? process.env.USERPROFILE ?? null : process.env.HOME ?? null;
}

/**
 * 后台会话（`claude --bg`）状态面：扫 `~/.claude/jobs/`，按项目归属过滤。
 * 归属键 = sessionId 精确匹配优先（state.json 带 claude 会话 UUID，与入参同源），
 * 匹配不上按 cwd 前缀判项目（jobs 目录全局共享，无过滤会把别项目的 bg 会话
 * 摆进本会话面板）。目录在但 state.json 缺 = 出生竞态，跳过。
 */
function readBackgroundSessions(
  projectPath: string,
  sessionId: string,
  cache: ActivityFactsCache,
): ActivityBackgroundSessionRow[] {
  const home = homeDirOf();
  if (!home) return [];
  let names: string[];
  try {
    names = readdirSync(join(home, '.claude', 'jobs'));
  } catch {
    return [];
  }
  const rows: ActivityBackgroundSessionRow[] = [];
  for (const name of names) {
    if (!JOB_DIR.test(name)) continue;
    const dir = join(home, '.claude', 'jobs', name);
    const res = readJsonCached<JobState>(cache, 'job-v1', join(dir, 'state.json'), (raw) =>
      JSON.parse(raw) as JobState,
    );
    if (!res.ok) continue;
    const j = res.value;
    const cwd = str(j.cwd);
    const jobSessionId = str(j.sessionId);
    const inProject =
      jobSessionId === sessionId ||
      (cwd !== null && projectPath !== '' && (cwd === projectPath || cwd.startsWith(projectPath + sep)));
    if (!inProject) continue;
    const state = str(j.state);
    if (!state) continue;
    const inFlight = j.inFlight && typeof j.inFlight === 'object' ? j.inFlight : null;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const updatedMs = typeof j.updatedAt === 'number' ? j.updatedAt : res.mtimeMs;
    const lastTouched = Math.max(updatedMs, res.mtimeMs);
    const active = state === 'working' || state === 'idle';
    const effectiveState = active && Date.now() - lastTouched > BG_SESSION_STALE_MS ? 'stopped' : state;
    rows.push({
      jobId: name,
      name: str(j.name),
      state: effectiveState,
      detail: str(j.detail),
      tempo: str(j.tempo),
      pending: { tasks: num(inFlight?.tasks), queued: num(inFlight?.queued) },
      sessionId: jobSessionId,
      cwd,
      startedAt: typeof j.createdAt === 'number' ? new Date(j.createdAt).toISOString() : null,
      updatedAt:
        typeof j.updatedAt === 'number' ? new Date(j.updatedAt).toISOString() : new Date(res.mtimeMs).toISOString(),
    });
  }
  return rows;
}

/**
 * durable 定时任务（项目 `.claude/scheduled_tasks.json`）：只认本会话创建的行
 * （createdBySessionId 过滤——宿主自己都防「从别的 checkout 拷来的文件」串行）。
 * 文件缺席/坏 JSON = 无 durable cron，静默回空。
 */
function readDurableTasks(projectPath: string, cache: ActivityFactsCache): JsonRead<DurableCron[]> {
  if (!projectPath) return { ok: true, value: [], mtimeMs: 0 };
  const res = readJsonCached<DurableCron[]>(cache, 'crons-v1', join(projectPath, '.claude', 'scheduled_tasks.json'), (raw) => {
    const parsed = JSON.parse(raw) as { tasks?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tasks)) {
      throw new Error('invalid scheduled_tasks.json');
    }
    return parsed.tasks.filter((t): t is DurableCron => !!t && typeof t === 'object');
  });
  if (!res.ok && res.missing) return { ok: true, value: [], mtimeMs: 0 };
  return res;
}

function cronsOfSession(tasks: readonly DurableCron[], sessionId: string): ActivityCronRow[] {
  const rows: ActivityCronRow[] = [];
  for (const j of tasks) {
    if (j.createdBySessionId !== sessionId) continue;
    const id = str(j.id);
    const cron = str(j.cron);
    const prompt = str(j.prompt);
    if (!id || !cron || !prompt) continue;
    rows.push({
      id,
      schedule: cron,
      recurring: j.recurring === true,
      prompt,
      source: 'durable',
    });
  }
  return rows;
}

function readDurableCrons(projectPath: string, sessionId: string, cache: ActivityFactsCache): ActivityCronRow[] {
  const res = readDurableTasks(projectPath, cache);
  return res.ok ? cronsOfSession(res.value, sessionId) : [];
}

/**
 * Workflow 工具编排运行的阶段结构：journal.jsonl 事件流（launched / started
 * {key, agentId, label, phase} / result {key, agentId}）——phase 宿主权威。
 * started 建 agent 行（status running），result 按 key 配对翻 completed；
 * 阶段按 journal 首现排序。journal 坏行跳过不断账。
 */
function readWorkflowPhases(subagentsDir: string): ActivityWorkflowRow[] {
  let wfNames: string[];
  try {
    wfNames = readdirSync(join(subagentsDir, 'workflows'));
  } catch {
    return [];
  }
  const rows: ActivityWorkflowRow[] = [];
  for (const runId of wfNames) {
    if (!WORKFLOW_DIR.test(runId)) continue;
    const dir = join(subagentsDir, 'workflows', runId);
    let raw: string;
    try {
      raw = readFileSync(join(dir, 'journal.jsonl'), 'utf8');
    } catch {
      continue; // journal 缺 = 只有目录壳，不出行
    }
    // 起止时刻：目录内文件 mtime 的最早/最晚（journal 事件无时间戳；mtime 秒级
    // 精度够 elapsed 展示）。
    let startedAt: string | undefined;
    let updatedAt: string | undefined;
    try {
      let min = Number.POSITIVE_INFINITY;
      let max = 0;
      for (const f of readdirSync(dir)) {
        const st = statSync(join(dir, f));
        min = Math.min(min, st.mtimeMs);
        max = Math.max(max, st.mtimeMs);
      }
      if (Number.isFinite(min)) {
        startedAt = new Date(min).toISOString();
        updatedAt = new Date(max).toISOString();
      }
    } catch {
      // 目录读不到就不带时刻
    }
    const byKey = new Map<
      string,
      { agentId: string; label: string; status: 'running' | 'completed'; phaseIndex: number }
    >();
    const phaseNames: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // 半行/坏行跳过
      }
      const type = str(e.type);
      const key = str(e.key);
      if (!key) continue;
      if (type === 'started') {
        const agentId = str(e.agentId);
        if (!agentId) continue;
        const phase = str(e.phase) ?? '';
        let phaseIndex = phaseNames.indexOf(phase);
        if (phaseIndex < 0) {
          phaseNames.push(phase);
          phaseIndex = phaseNames.length - 1;
        }
        byKey.set(key, { agentId, label: str(e.label) ?? agentId, status: 'running', phaseIndex });
      } else if (type === 'result') {
        const row = byKey.get(key);
        if (row) row.status = 'completed';
      }
    }
    if (byKey.size === 0) continue;
    const phases: ActivityWorkflowPhase[] = phaseNames.map((name) => ({ name, agents: [] }));
    let completed = 0;
    for (const row of byKey.values()) {
      const { phaseIndex, ...agent } = row;
      phases[phaseIndex]?.agents.push(agent);
      if (row.status === 'completed') completed++;
    }
    const status = completed === byKey.size ? 'completed' : 'running';
    rows.push({ runId, status, phases, ...(startedAt ? { startedAt, updatedAt } : {}) });
  }
  return rows;
}

export const CLAUDE_ACTIVITY: ActivitySurface = {
  stamp: jobsStamp,
  // claude 全八类（agents/tasks/crons/backgroundSessions/workflows = 文件面；
  // shells/monitors/messages = 事件面 frameFacts 喂的 server 账）。
  kinds: ['agents', 'tasks', 'shells', 'monitors', 'crons', 'backgroundSessions', 'workflows', 'messages'],
  async sessionActivity({ sessionId, transcriptPath, projectPath }, cache) {
    const factsCache = cacheOf(cache);
    const agents: ActivityAgentRow[] = [];
    const dir = this.subagentsDirOf(transcriptPath);
    if (dir) {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        names = [];
      }
      for (const name of names) {
        const m = AGENT_FILE.exec(name);
        if (!m) continue;
        const agentId = m[1]!;
        const file = join(dir, name);
        let agentType: string | undefined;
        let description: string | undefined;
        let metaModel: string | null = null;
        const metaRes = readJsonCached<AgentMeta>(
          factsCache,
          'agent-meta-v1',
          join(dir, `agent-${agentId}.meta.json`),
          (raw) => JSON.parse(raw) as AgentMeta,
        );
        if (metaRes.ok) {
          agentType = str(metaRes.value.agentType) ?? undefined;
          description = str(metaRes.value.description) ?? undefined;
          metaModel = str(metaRes.value.model) ?? str(metaRes.value.pickedEffortModel);
        }
        const head = readAgentHead(file, factsCache);
        const model = head.model ?? metaModel;
        agents.push({
          agentId,
          ...(agentType ? { agentType } : {}),
          ...(description ? { description } : {}),
          ...(model ? { model } : {}),
          status: 'running', // 终态由 server 的事件账翻转（SubagentStop）
          transcriptPath: file,
          startedAt: head.startedAt,
          updatedAt: head.updatedAt,
        });
      }
    }
    const tasksDir = tasksDirOf(sessionId);
    const rows = tasksDir ? readTasks(tasksDir, factsCache) : null;
    return {
      agents,
      tasks: rows && rows.length > 0 ? rows : null,
      crons: readDurableCrons(projectPath ?? '', sessionId, factsCache),
      backgroundSessions: readBackgroundSessions(projectPath ?? '', sessionId, factsCache),
      workflows: dir ? readWorkflowPhases(dir) : [],
    };
  },

  async sessionCrons({ sessionId, projectPath }, cache) {
    const res = readDurableTasks(projectPath ?? '', cacheOf(cache));
    if (!res.ok) throw new Error('scheduled_tasks.json unreadable');
    return cronsOfSession(res.value, sessionId);
  },

  async agentTranscript({ transcriptPath, offset }) {
    const size = transcriptSize(transcriptPath);
    if (size === null) return null;
    const cur: LineCursor = { offset: offset ?? 0 };
    const lines = readNewLines(transcriptPath, cur, size);
    if (lines === null) return null;
    const segs: NarrationText[] = [];
    for (const line of lines) {
      // 预筛同主转录旁白：assistant 条目行才值得 parse。子 agent 转录里
      // isSidechain 恒真——不过滤（那是主链旁白的语义，见 narration.ts）。
      if (!line.includes('"type":"assistant"')) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (entry.type !== 'assistant') continue;
      const seg = assistantTextOf(entry);
      if (seg) segs.push(seg);
    }
    return { segs, nextOffset: cur.offset >= size ? null : cur.offset };
  },

  async shellOutput({ taskId, sessionId, outputPath, bytes }) {
    const file = shellOutputFileOf({ taskId, sessionId, outputPath });
    if (!file) return null;
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return null;
    }
    const cap = bytes ?? 32 * 1024;
    const text = readTail(file, cap);
    if (text === null) return null;
    return { text, truncated: size > cap };
  },

  async shellExited({ taskId, sessionId, outputPath }) {
    const file = shellOutputFileOf({ taskId, sessionId, outputPath });
    if (!file) return null;
    const tail = readTail(file, 512);
    if (tail === null) return null;
    return /\[(?:exited with code -?\d+|killed)\]\s*$/.test(tail);
  },

  subagentsDirOf(transcriptPath) {
    if (!transcriptPath) return null;
    // 结构：`<projects>/<slug>/<会话id>.jsonl` + `<projects>/<slug>/<会话id>/subagents/`
    // ——子 agent 目录挂在**去掉 .jsonl 的同名目录**下，不在转录文件旁边。
    return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
  },
};
