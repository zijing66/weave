export interface AutoIndexConfig {
  enabled: boolean;
  delayMs: number;
}

export interface PendingEdit {
  path: string;
  firstSeenMs: number;
  lastSeenMs: number;
  indexing: boolean;
}

interface PendingEntry {
  firstSeenMs: number;
  lastSeenMs: number;
}

interface ProjectState {
  files: Map<string, PendingEntry>;
  fullRescan: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inflightStartedAt: number | null;
  failures: number;
  degradedReason: string | null;
  firstAt: number;
}

const FULL_RESCAN_FILE_RATIO = 0.2;
const MAX_WAIT_FACTOR = 5;
const MIN_MAX_WAIT_MS = 10_000;
const MIN_DELAY_MS = 200;
const MAX_DELAY_MS = 300_000;
const QUICK_SYNC_MAX_PENDING = 2;
const QUICK_SYNC_QUIET_MS = 300;
const MAX_FAILURES = 5;
const MAX_RETRY_BACKOFF_MS = 30_000;

function delayOf(config: AutoIndexConfig): number {
  return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.floor(config.delayMs) || 0));
}

function quickDelayOf(delayMs: number): number {
  return Math.max(100, Math.min(QUICK_SYNC_QUIET_MS, delayMs));
}

/**
 * 事件驱动的架构增量索引延迟器：合并一批文件变更，静默期到点后只触发一次
 * 增量重建；持续编辑超过 maxWait 也强制落一次，避免饿死。pending 在同步
 * 开始后保留，成功提交才按 lastSeenMs <= syncStarted 移除；同步中到达的
 * 编辑和失败批次都留在 pending 里，宁可多报一次 stale，不漏报 fresh。
 */
export class ArchitectureAutoIndexScheduler {
  private readonly states = new Map<number, ProjectState>();
  private closed = false;

  constructor(
    private readonly opts: {
      config: () => AutoIndexConfig;
      indexedFilesOf: (projectId: number) => number;
      onFlush: (projectId: number, changedFiles: string[], startedAt: number, fullRescan: boolean) => boolean | 'done';
    },
  ) {}

  private stateOf(projectId: number): ProjectState {
    let state = this.states.get(projectId);
    if (!state) {
      state = {
        files: new Map(),
        fullRescan: false,
        timer: null,
        inflightStartedAt: null,
        failures: 0,
        degradedReason: null,
        firstAt: 0,
      };
      this.states.set(projectId, state);
    }
    return state;
  }

  record(projectId: number, filePath: string): void {
    if (this.closed) return;
    const config = this.opts.config();
    if (!config.enabled) return;
    const state = this.stateOf(projectId);
    if (state.degradedReason) return;
    const now = Date.now();
    const existing = state.files.get(filePath);
    state.files.set(filePath, {
      firstSeenMs: existing?.firstSeenMs ?? now,
      lastSeenMs: now,
    });
    if (!state.firstAt) state.firstAt = now;
    if (state.inflightStartedAt !== null) return;
    this.schedule(projectId, state, config);
  }

  recordFull(projectId: number): void {
    if (this.closed) return;
    const config = this.opts.config();
    if (!config.enabled) return;
    const state = this.stateOf(projectId);
    if (state.degradedReason) return;
    state.fullRescan = true;
    if (!state.firstAt) state.firstAt = Date.now();
    if (state.inflightStartedAt !== null) return;
    this.schedule(projectId, state, config, true);
  }

  private schedule(projectId: number, state: ProjectState, config: AutoIndexConfig, fullDelay = false): void {
    if (state.timer) clearTimeout(state.timer);
    const delayMs = delayOf(config);
    const quick = !fullDelay && state.files.size > 0 && state.files.size <= QUICK_SYNC_MAX_PENDING;
    const baseDelay = quick ? quickDelayOf(delayMs) : delayMs;
    const maxWaitMs = Math.max(delayMs * MAX_WAIT_FACTOR, MIN_MAX_WAIT_MS);
    const remaining = maxWaitMs - (Date.now() - (state.firstAt || Date.now()));
    const wait = Math.max(50, Math.min(baseDelay, remaining));
    state.timer = setTimeout(() => this.flush(projectId), wait);
    state.timer.unref?.();
  }

  private scheduleRetry(projectId: number, state: ProjectState, delayMs: number): void {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => this.flush(projectId), Math.max(50, delayMs));
    state.timer.unref?.();
  }

  private exceedsFullRescanRatio(projectId: number, state: ProjectState): boolean {
    const indexedFiles = this.opts.indexedFilesOf(projectId);
    if (!Number.isFinite(indexedFiles) || indexedFiles <= 0) return false;
    const threshold = Math.max(1, Math.ceil(indexedFiles * FULL_RESCAN_FILE_RATIO));
    return state.files.size > threshold;
  }

  private safeExceedsFullRescanRatio(projectId: number, state: ProjectState): boolean {
    try {
      return this.exceedsFullRescanRatio(projectId, state);
    } catch {
      return false;
    }
  }

  private flush(projectId: number): void {
    const state = this.states.get(projectId);
    if (!state) return;
    state.timer = null;
    if (this.closed || state.degradedReason || state.inflightStartedAt !== null) return;
    if (state.files.size === 0 && !state.fullRescan) return;
    const files = [...state.files.keys()];
    const fullRescan = state.fullRescan || this.safeExceedsFullRescanRatio(projectId, state);
    const startedAt = Date.now();
    let accepted: boolean | 'done' = false;
    try {
      accepted = this.opts.onFlush(projectId, files, startedAt, fullRescan);
    } catch {
      accepted = false;
    }
    if (accepted === 'done') {
      state.files.clear();
      state.fullRescan = false;
      state.firstAt = 0;
      return;
    }
    if (accepted) {
      state.inflightStartedAt = startedAt;
      state.fullRescan = false;
      return;
    }
    const config = this.opts.config();
    this.scheduleRetry(projectId, state, delayOf(config));
  }

  complete(projectId: number, startedAt: number, ok: boolean): void {
    const state = this.states.get(projectId);
    if (!state || state.inflightStartedAt !== startedAt) return;
    state.inflightStartedAt = null;
    if (ok) {
      this.applySuccess(projectId, state, startedAt);
      return;
    }
    state.failures += 1;
    if (state.failures >= MAX_FAILURES) {
      state.degradedReason = `auto-index failed ${state.failures} times in a row`;
      return;
    }
    const config = this.opts.config();
    const delay = Math.min(delayOf(config) * 2 ** Math.max(0, state.failures - 1), MAX_RETRY_BACKOFF_MS);
    this.scheduleRetry(projectId, state, delay);
  }

  release(projectId: number, startedAt: number, drop: boolean): void {
    const state = this.states.get(projectId);
    if (!state || state.inflightStartedAt !== startedAt) return;
    state.inflightStartedAt = null;
    if (drop) {
      state.files.clear();
      state.fullRescan = false;
      state.firstAt = 0;
      return;
    }
    const config = this.opts.config();
    this.scheduleRetry(projectId, state, delayOf(config));
  }

  noteSuccess(projectId: number, startedAt: number): void {
    const state = this.states.get(projectId);
    if (!state) return;
    state.failures = 0;
    state.degradedReason = null;
    if (state.inflightStartedAt !== null && state.inflightStartedAt <= startedAt) {
      state.inflightStartedAt = null;
    }
    this.applySuccess(projectId, state, startedAt);
  }

  private applySuccess(projectId: number, state: ProjectState, startedAt: number): void {
    for (const [filePath, info] of state.files) {
      if (info.lastSeenMs <= startedAt) state.files.delete(filePath);
    }
    if (state.files.size === 0 && !state.fullRescan) {
      state.firstAt = 0;
      return;
    }
    let first = Number.POSITIVE_INFINITY;
    for (const info of state.files.values()) first = Math.min(first, info.firstSeenMs);
    state.firstAt = Number.isFinite(first) ? first : Date.now();
    if (!this.closed) this.schedule(projectId, state, this.opts.config(), state.files.size === 0);
  }

  getPending(projectId: number): PendingEdit[] {
    const state = this.states.get(projectId);
    if (!state) return [];
    const out: PendingEdit[] = [];
    for (const [filePath, info] of state.files) {
      out.push({
        path: filePath,
        firstSeenMs: info.firstSeenMs,
        lastSeenMs: info.lastSeenMs,
        indexing: state.inflightStartedAt !== null && info.lastSeenMs <= state.inflightStartedAt,
      });
    }
    return out;
  }

  isIndexing(projectId: number): boolean {
    return this.states.get(projectId)?.inflightStartedAt != null;
  }

  degradedReason(projectId: number): string | null {
    return this.states.get(projectId)?.degradedReason ?? null;
  }

  cancel(projectId: number): void {
    const state = this.states.get(projectId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.files.clear();
    state.fullRescan = false;
    state.firstAt = 0;
  }

  close(): void {
    this.closed = true;
    for (const state of this.states.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.states.clear();
  }
}
