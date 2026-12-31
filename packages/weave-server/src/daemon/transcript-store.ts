import { statSync } from 'node:fs';
import type { Harness } from '@weavecode/core';
import type {
  CommandExecution,
  HarnessRegistry,
  NarrationText,
  PromptOriginSet,
  RewindMark,
  RewindPoint,
  SessionRecap,
  WidgetCallRow,
} from '@weavecode/harness';
import {
  fileIdentityOf,
  IngestConflictError,
  ingestTranscriptFile,
  openTranscriptStore,
  type FactRow,
  type TranscriptStore,
} from '@weavecode/transcript-store';
import { getTranscriptStorePath } from '../db/paths.js';
import { DEFAULT_EVENT_RETENTION_DAYS, readDaemonSettingsSync } from './settings.js';
import {
  asStoreProjector,
  startTranscriptIngestWorker,
  type TranscriptIngestWorker,
} from './transcript-ingest-worker.js';

function payloadOf(row: FactRow): Record<string, unknown> {
  return row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? (row.payload as Record<string, unknown>)
    : {};
}

function mapRecap(row: FactRow): SessionRecap {
  const p = payloadOf(row);
  const recap: SessionRecap = {
    at: row.at,
    text: typeof p.text === 'string' ? p.text : '',
  };
  if (typeof p.uuid === 'string') recap.uuid = p.uuid;
  return recap;
}

function mapNarration(row: FactRow, generation?: number): NarrationText {
  const p = payloadOf(row);
  const out: NarrationText = {
    at: row.at,
    text: typeof p.text === 'string' ? p.text : '',
    key: row.key,
    seq: row.seq,
  };
  if (generation !== undefined) out.generation = generation;
  if (typeof p.uuid === 'string') out.uuid = p.uuid;
  if (typeof p.promptIndex === 'number') out.promptIndex = p.promptIndex;
  if (typeof p.turnIndex === 'number') out.turnIndex = p.turnIndex;
  if (p.tokens && typeof p.tokens === 'object') {
    const tokens = p.tokens as { in?: unknown; out?: unknown };
    if (typeof tokens.in === 'number' && typeof tokens.out === 'number') {
      out.tokens = { in: tokens.in, out: tokens.out };
    }
  }
  return out;
}

function mapRewindMark(row: FactRow): RewindMark {
  const p = payloadOf(row);
  return {
    at: row.at ?? '',
    boundaryAt: typeof p.boundaryAt === 'string' ? p.boundaryAt : null,
  };
}

function mapRewindPoint(row: FactRow, index: number): RewindPoint {
  const p = payloadOf(row);
  const point: RewindPoint = {
    index,
    text: typeof p.text === 'string' ? p.text : '',
    at: row.at ?? '',
  };
  if (typeof p.uuid === 'string') point.turnId = p.uuid;
  return point;
}

function mapCommands(rows: FactRow[]): CommandExecution[] {
  const outputs = new Map<string, string>();
  for (const row of rows) {
    if (row.kind !== 'command_output') continue;
    const p = payloadOf(row);
    if (typeof p.output === 'string' && p.output !== '') outputs.set(row.key, p.output);
  }
  const out: CommandExecution[] = [];
  for (const row of rows) {
    if (row.kind !== 'command') continue;
    const p = payloadOf(row);
    const name = typeof p.name === 'string' ? p.name : '';
    if (!name) continue;
    const exec: CommandExecution = {
      name,
      args: typeof p.args === 'string' ? p.args : '',
      at: typeof p.at === 'string' ? p.at : (row.at ?? ''),
    };
    if (p.sigil === '!' || p.sigil === '/') exec.sigil = p.sigil;
    const output = outputs.get(row.key);
    if (output !== undefined) exec.output = output;
    out.push(exec);
  }
  return out;
}

function mapWidgets(rows: FactRow[]): WidgetCallRow[] {
  const results = new Map<string, { status: 'ok' | 'error'; output: unknown; widget: WidgetCallRow['widget'] }>();
  for (const row of rows) {
    if (row.kind !== 'widget_result') continue;
    const p = payloadOf(row);
    results.set(row.key, {
      status: p.status === 'error' ? 'error' : 'ok',
      output: p.output ?? null,
      widget: p.widget && typeof p.widget === 'object' ? (p.widget as WidgetCallRow['widget']) : null,
    });
  }
  const out: WidgetCallRow[] = [];
  for (const row of rows) {
    if (row.kind !== 'widget_call') continue;
    const p = payloadOf(row);
    const result = results.get(row.key);
    out.push({
      callId: row.key,
      at: row.at,
      toolKey: typeof p.toolKey === 'string' ? p.toolKey : '',
      server: typeof p.server === 'string' ? p.server : '',
      tool: typeof p.tool === 'string' ? p.tool : '',
      input: p.input ?? null,
      status: result?.status ?? null,
      output: result?.output ?? null,
      widget:
        result?.widget ??
        (p.widget && typeof p.widget === 'object' ? (p.widget as WidgetCallRow['widget']) : null),
    });
  }
  return out;
}

function mapPromptOrigins(rows: FactRow[]): PromptOriginSet[] {
  const out: PromptOriginSet[] = [];
  for (const row of rows) {
    const p = payloadOf(row);
    const promptId = typeof p.promptId === 'string' ? p.promptId : row.key;
    const origin = typeof p.origin === 'string' ? p.origin : '';
    const promptDigest = typeof p.promptDigest === 'string' ? p.promptDigest : '';
    if (origin) out.push({ promptId, origin, promptDigest });
  }
  return out;
}

export class TranscriptStoreService {
  private readonly store: TranscriptStore;
  private readonly harnesses: HarnessRegistry;
  private readonly worker: TranscriptIngestWorker | null;
  private workerFailed = false;
  private readonly ingestInflight = new Map<string, Promise<boolean>>();
  private readonly deleteTail = new Map<string, Promise<void>>();
  private closePromise: Promise<void> | null = null;
  private lastPruneDay = -1;

  constructor(options: { harnesses: HarnessRegistry; dbPath?: string; ingestWorker?: boolean }) {
    this.harnesses = options.harnesses;
    const dbPath = options.dbPath ?? getTranscriptStorePath();
    this.store = openTranscriptStore(dbPath, { synchronous: 'off' });
    const useWorker =
      options.ingestWorker ??
      (dbPath !== ':memory:' && process.env.WEAVE_TRANSCRIPT_INGEST_WORKERS !== '0');
    if (useWorker && dbPath !== ':memory:') {
      try {
        this.worker = startTranscriptIngestWorker(dbPath);
      } catch {
        this.worker = null;
      }
    } else {
      this.worker = null;
    }
  }

  supports(harness: Harness): boolean {
    return Boolean(this.harnesses.get(harness)?.transcriptProjector);
  }

  private retentionCutoff(day: number): string {
    const retentionDays =
      readDaemonSettingsSync().events?.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
    return new Date((day - retentionDays) * 86_400_000).toISOString();
  }

  private todayCutoff(): string {
    return this.retentionCutoff(Math.floor(Date.now() / 86_400_000));
  }

  resetPrune(): void {
    this.lastPruneDay = -1;
  }

  /** 按全局 events.retentionDays 清理过期派生事实（每天至多一次；游标保留）。 */
  pruneExpired(): number {
    const day = Math.floor(Date.now() / 86_400_000);
    if (day === this.lastPruneDay) return 0;
    const cutoff = this.retentionCutoff(day);
    if (this.worker && !this.workerFailed) {
      this.worker.pruneBefore(cutoff);
      this.lastPruneDay = day;
      return 0;
    }
    try {
      const removed = this.store.pruneBefore(cutoff);
      this.lastPruneDay = day;
      return removed.facts + removed.events;
    } catch {
      return 0;
    }
  }

  private isFreshSource(sessionId: string, harness: Harness, transcriptPath: string): boolean {
    const source = this.store.getSource(sessionId, transcriptPath);
    if (!source || source.harness !== harness) return false;
    if (source.projectorState === null || source.projectorState === undefined) return false;
    try {
      const stat = statSync(transcriptPath);
      if (
        source.ingestedOffset !== stat.size ||
        source.fileIdentity !== fileIdentityOf(stat) ||
        (source.sourceMtimeMs !== null && source.sourceMtimeMs !== stat.mtimeMs)
      ) {
        return false;
      }
      if (source.sourceMtimeMs === null) {
        try {
          this.store.updateSourceMtime(sessionId, transcriptPath, stat.mtimeMs);
        } catch {
          /* 缓存可重建：补 mtime 失败不拦读 */
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private async ensureIngested(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<boolean> {
    if (!transcriptPath) return false;
    const surface = this.harnesses.get(harness)?.transcriptProjector;
    if (!surface) return false;
    const existing = this.ingestInflight.get(sessionId);
    if (existing) return existing;
    const run = this.runEnsure(sessionId, harness, transcriptPath).finally(() => {
      if (this.ingestInflight.get(sessionId) === run) this.ingestInflight.delete(sessionId);
    });
    this.ingestInflight.set(sessionId, run);
    return run;
  }

  private async runEnsure(
    sessionId: string,
    harness: Harness,
    transcriptPath: string,
  ): Promise<boolean> {
    const pendingDelete = this.deleteTail.get(sessionId);
    if (pendingDelete) await pendingDelete;
    if (this.worker && !this.workerFailed) {
      try {
        return await this.worker.ingest({
          sessionId,
          harness,
          transcriptPath,
          pruneBeforeIso: this.todayCutoff(),
        });
      } catch {
        this.workerFailed = true;
      }
    }
    return this.ensureInline(sessionId, harness, transcriptPath);
  }

  private async ensureInline(
    sessionId: string,
    harness: Harness,
    transcriptPath: string,
  ): Promise<boolean> {
    const surface = this.harnesses.get(harness)?.transcriptProjector;
    if (!surface) return false;
    try {
      if (this.isFreshSource(sessionId, harness, transcriptPath)) return true;
      const sources = this.store.listSources(sessionId);
      if (sources.some((s) => s.sourceKey !== transcriptPath)) {
        this.store.deleteScope(sessionId);
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const ingested = await ingestTranscriptFile(this.store, {
            scopeId: sessionId,
            sourceKey: transcriptPath,
            harness,
            filePath: transcriptPath,
            factory: () => asStoreProjector(surface.createProjector()),
          });
          if (ingested.rebuilt) {
            try {
              this.store.pruneBefore(this.todayCutoff(), sessionId);
            } catch {
              /* 缓存可重建：清理失败不拦查询 */
            }
          }
          return true;
        } catch (err) {
          if (err instanceof IngestConflictError && attempt === 0) continue;
          throw err;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  async narration(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<NarrationText[] | null> {
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return null;
    try {
      return this.store
        .readFacts({ scopeId: sessionId, kinds: ['narration'] })
        .map(mapNarration);
    } catch {
      return null;
    }
  }

  async narrationPage(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
    opts: { limit: number; beforeSeq?: number; generation?: number },
  ): Promise<{
    supported: true;
    narration: NarrationText[] | null;
    hasMore: boolean;
    nextBeforeSeq: number | null;
    generation: number | null;
    reset: boolean;
  }> {
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) {
      return {
        supported: true,
        narration: null,
        hasMore: false,
        nextBeforeSeq: null,
        generation: null,
        reset: false,
      };
    }
    try {
      const snap = this.store.getSnapshot(sessionId);
      const reset = opts.generation !== undefined && opts.generation !== snap.generation;
      const limit = Math.max(1, Math.min(500, Math.floor(opts.limit)));
      const rows = this.store.readFacts({
        scopeId: sessionId,
        kinds: ['narration'],
        orderBy: 'seq',
        orderDir: 'desc',
        ...(!reset && opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
        limit: limit + 1,
      });
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit).reverse();
      const narration = page.map((row) => mapNarration(row, snap.generation));
      return {
        supported: true,
        narration,
        hasMore,
        nextBeforeSeq: hasMore ? (page[0]?.seq ?? null) : null,
        generation: snap.generation,
        reset,
      };
    } catch {
      return {
        supported: true,
        narration: null,
        hasMore: false,
        nextBeforeSeq: null,
        generation: null,
        reset: false,
      };
    }
  }

  /** 最近一条 recap；undefined = 该 harness 无转录投影/摄入失败（交回落面）。 */
  async recap(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<SessionRecap | null | undefined> {
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return undefined;
    try {
      const rows = this.store.readFacts({ scopeId: sessionId, kinds: ['recap'] });
      const last = rows[rows.length - 1];
      return last ? mapRecap(last) : null;
    } catch {
      return undefined;
    }
  }

  async rewinds(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<RewindMark[] | null> {
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return null;
    try {
      return this.store
        .readFacts({ scopeId: sessionId, kinds: ['rewind_mark'] })
        .map(mapRewindMark);
    } catch {
      return null;
    }
  }

  async rewindPoints(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<RewindPoint[] | null> {
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return null;
    try {
      return this.store
        .readFacts({ scopeId: sessionId, kinds: ['rewind_point'] })
        .map(mapRewindPoint);
    } catch {
      return null;
    }
  }

  async commands(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
    opts?: { wait?: boolean },
  ): Promise<CommandExecution[] | null> {
    if (opts?.wait === false) {
      if (!transcriptPath || !this.supports(harness)) return null;
      if (!this.isFreshSource(sessionId, harness, transcriptPath)) {
        if (!this.ingestInflight.has(sessionId)) {
          void this.ensureIngested(sessionId, harness, transcriptPath);
        }
        return null;
      }
      const source = this.store.getSource(sessionId, transcriptPath);
      if (
        !source ||
        source.harness !== harness ||
        source.projectorState === null ||
        source.projectorState === undefined
      ) {
        return null;
      }
      try {
        return mapCommands(
          this.store.readFacts({ scopeId: sessionId, kinds: ['command', 'command_output'] }),
        );
      } catch {
        return null;
      }
    }
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return null;
    try {
      return mapCommands(
        this.store.readFacts({ scopeId: sessionId, kinds: ['command', 'command_output'] }),
      );
    } catch {
      return null;
    }
  }

  async widgets(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<WidgetCallRow[] | null> {
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return null;
    try {
      return mapWidgets(
        this.store.readFacts({ scopeId: sessionId, kinds: ['widget_call', 'widget_result'] }),
      );
    } catch {
      return null;
    }
  }

  async promptOrigins(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
    opts?: { wait?: boolean },
  ): Promise<PromptOriginSet[] | null> {
    if (opts?.wait === false) {
      if (!transcriptPath) return null;
      const fresh = this.isFreshSource(sessionId, harness, transcriptPath);
      if (!fresh && !this.ingestInflight.has(sessionId)) {
        void this.ensureIngested(sessionId, harness, transcriptPath);
      }
      if (!fresh) return null;
      try {
        return mapPromptOrigins(
          this.store.readFacts({ scopeId: sessionId, kinds: ['prompt_origin'] }),
        );
      } catch {
        return null;
      }
    }
    if (!(await this.ensureIngested(sessionId, harness, transcriptPath))) return null;
    try {
      return mapPromptOrigins(
        this.store.readFacts({ scopeId: sessionId, kinds: ['prompt_origin'] }),
      );
    } catch {
      return null;
    }
  }

  deleteScope(sessionId: string): void {
    const prev = this.ingestInflight.get(sessionId);
    this.ingestInflight.delete(sessionId);
    if (this.worker && !this.workerFailed) {
      this.worker.deleteScope(sessionId);
      return;
    }
    const remove = (): void => {
      try {
        this.store.deleteScope(sessionId);
      } catch {
        /* 缓存可重建：删失败不拦会话清理 */
      }
    };
    const pending = this.deleteTail.get(sessionId);
    if (!prev && !pending) {
      remove();
      return;
    }
    const base = pending ?? Promise.resolve();
    const waitPrev = prev ? (prev.then(() => undefined, () => undefined) as Promise<void>) : Promise.resolve();
    const run = Promise.all([base, waitPrev]).then(remove, remove);
    this.deleteTail.set(sessionId, run);
    void run.finally(() => {
      if (this.deleteTail.get(sessionId) === run) this.deleteTail.delete(sessionId);
    });
  }

  pruneOrphans(validSessionIds: ReadonlySet<string>): number {
    if (this.worker && !this.workerFailed) {
      this.worker.pruneOrphans([...validSessionIds]);
      return 0;
    }
    let removed = 0;
    const scopes = new Set(this.store.listSources().map((source) => source.scopeId));
    for (const scopeId of scopes) {
      if (validSessionIds.has(scopeId)) continue;
      this.deleteScope(scopeId);
      removed += 1;
    }
    return removed;
  }

  stats(): { sources: number; events: number; facts: number; retired: number } {
    return this.store.stats();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const done = (): void => {
      try {
        this.store.close();
      } catch {
        /* already closed */
      }
    };
    this.closePromise = this.worker
      ? this.worker.close().then(done, done)
      : (done(), Promise.resolve());
    return this.closePromise;
  }
}
