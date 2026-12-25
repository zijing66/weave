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
  TranscriptProjector as HarnessProjector,
  WidgetCallRow,
} from '@weavecode/harness';
import {
  ingestTranscriptFile,
  openTranscriptStore,
  type FactRow,
  type TranscriptProjector as StoreProjector,
  type TranscriptStore,
} from '@weavecode/transcript-store';
import { getTranscriptStorePath } from '../db/paths.js';
import { DEFAULT_EVENT_RETENTION_DAYS, readDaemonSettingsSync } from './settings.js';

function asStoreProjector(projector: HarnessProjector): StoreProjector {
  const adapter: StoreProjector = {
    get seq() {
      return projector.seq;
    },
    feed(line, out) {
      projector.feed(line, out);
    },
    serialize() {
      return projector.serialize();
    },
  };
  if (projector.restore) {
    adapter.restore = (state) => projector.restore!(state);
  }
  return adapter;
}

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

function mapNarration(row: FactRow): NarrationText {
  const p = payloadOf(row);
  const out: NarrationText = {
    at: row.at,
    text: typeof p.text === 'string' ? p.text : '',
  };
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
  private readonly inflight = new Map<string, Promise<void>>();
  private lastPruneDay = -1;

  constructor(options: { harnesses: HarnessRegistry; dbPath?: string }) {
    this.harnesses = options.harnesses;
    this.store = openTranscriptStore(options.dbPath ?? getTranscriptStorePath(), {
      synchronous: 'off',
    });
  }

  private retentionCutoff(day: number): string {
    const retentionDays =
      readDaemonSettingsSync().events?.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
    return new Date((day - retentionDays) * 86_400_000).toISOString();
  }

  resetPrune(): void {
    this.lastPruneDay = -1;
  }

  /** 按全局 events.retentionDays 清理过期派生事实（每天至多一次；游标保留）。 */
  pruneExpired(): number {
    const day = Math.floor(Date.now() / 86_400_000);
    if (day === this.lastPruneDay) return 0;
    try {
      const removed = this.store.pruneBefore(this.retentionCutoff(day));
      this.lastPruneDay = day;
      return removed.facts + removed.events;
    } catch {
      return 0;
    }
  }

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.inflight.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.set(key, tail);
    void tail.finally(() => {
      if (this.inflight.get(key) === tail) this.inflight.delete(key);
    });
    return run;
  }

  private async ensureIngested(
    sessionId: string,
    harness: Harness,
    transcriptPath: string | null,
  ): Promise<boolean> {
    if (!transcriptPath) return false;
    const surface = this.harnesses.get(harness)?.transcriptProjector;
    if (!surface) return false;
    return this.serialize(sessionId, async () => {
      try {
        const sources = this.store.listSources(sessionId);
        if (sources.some((s) => s.sourceKey !== transcriptPath)) {
          this.store.deleteScope(sessionId);
        }
        const ingested = await ingestTranscriptFile(this.store, {
          scopeId: sessionId,
          sourceKey: transcriptPath,
          harness,
          filePath: transcriptPath,
          factory: () => asStoreProjector(surface.createProjector()),
        });
        if (ingested.rebuilt) {
          try {
            this.store.pruneBefore(
              this.retentionCutoff(Math.floor(Date.now() / 86_400_000)),
              sessionId,
            );
          } catch {
            /* 缓存可重建：清理失败不拦查询 */
          }
        }
        return true;
      } catch {
        return false;
      }
    });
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
  ): Promise<CommandExecution[] | null> {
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
      const source = this.store
        .listSources(sessionId)
        .find((s) => s.sourceKey === transcriptPath && s.harness === harness);
      let fresh = false;
      if (source) {
        try {
          fresh = statSync(transcriptPath).size === source.ingestedOffset;
        } catch {
          fresh = false;
        }
      }
      if (!fresh && !this.inflight.has(sessionId)) {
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
    const remove = (): void => {
      try {
        this.store.deleteScope(sessionId);
      } catch {
        /* 缓存可重建：删失败不拦会话清理 */
      }
    };
    const prev = this.inflight.get(sessionId);
    if (!prev) {
      remove();
      return;
    }
    const tail = prev.then(remove, remove);
    this.inflight.set(sessionId, tail);
    void tail.finally(() => {
      if (this.inflight.get(sessionId) === tail) this.inflight.delete(sessionId);
    });
  }

  pruneOrphans(validSessionIds: ReadonlySet<string>): number {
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

  close(): void {
    this.store.close();
  }
}
