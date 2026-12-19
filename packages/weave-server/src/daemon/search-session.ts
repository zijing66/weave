import { createHash } from 'node:crypto';
import { scopedProjectIds } from './caller-scope.js';
import type { ParsedQuery } from './search-query.js';

export const SEARCH_GROUPS = ['sessions', 'messages', 'files', 'content'] as const;
export type SearchGroup = (typeof SEARCH_GROUPS)[number];

export const DEFAULT_GROUP_LIMIT = 20;
export const MAX_GROUP_LIMIT = 100;
export const DEFAULT_BUDGET_MS = 1500;
export const MAX_BUDGET_MS = 5000;

const SESSION_TTL_MS = 60_000;
const MAX_SESSIONS = 32;
export const MAX_GROUP_ITEMS = 300;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const IDLE_ABORT_MS = 2000;

export interface PageMeta {
  hasMore: boolean;
  nextCursor: string | null;
  nextOffset: number;
  total: number | null;
  truncated: boolean;
  pending: boolean;
  skippedProjects: number;
}

export interface GroupPage<T> {
  searchId: string;
  items: T[];
  page: PageMeta;
}

export interface GroupSink<T> {
  readonly signal: AbortSignal;
  readonly cap: number;
  push(item: T): boolean;
  setTotal(total: number | null): void;
  setSkippedProjects(count: number): void;
  finish(opts?: { truncated?: boolean }): void;
}

export type GroupRunner<T> = (sink: GroupSink<T>) => Promise<void> | void;

export class CursorExpiredError extends Error {
  constructor() {
    super('search cursor expired');
    this.name = 'CursorExpiredError';
  }
}

export class SearchAbortedError extends Error {
  constructor() {
    super('search aborted');
    this.name = 'AbortError';
  }
}

interface GroupState<T = unknown> {
  items: T[];
  done: boolean;
  truncated: boolean;
  error: string | null;
  total: number | null;
  skippedProjects: number;
  bytes: number;
  abort: AbortController;
  started: boolean;
  listeners: Set<() => void>;
}

interface SearchSession {
  id: string;
  key: string;
  qf: string;
  createdAt: number;
  lastAccessAt: number;
  delivered: boolean;
  bytes: number;
  waiters: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  groups: Partial<Record<SearchGroup, GroupState>>;
}

interface CursorPayload {
  v: 1;
  sid: string;
  g: SearchGroup;
  o: number;
  qf: string;
}

function encodeCursor(p: CursorPayload): string {
  return Buffer.from(JSON.stringify(p), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): CursorPayload | null {
  try {
    const p = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as CursorPayload;
    if (p?.v !== 1) return null;
    if (typeof p.sid !== 'string' || !p.sid) return null;
    if (!SEARCH_GROUPS.includes(p.g)) return null;
    if (!Number.isInteger(p.o) || p.o < 0) return null;
    if (typeof p.qf !== 'string' || !p.qf) return null;
    return p;
  } catch {
    return null;
  }
}

function scopeKeyOf(): string {
  const ids = scopedProjectIds();
  if (ids === null) return 'local';
  return `scope:${[...ids].sort((a, b) => a - b).join(',')}`;
}

function queryKeyOf(parsed: ParsedQuery): string {
  return JSON.stringify({
    terms: parsed.terms,
    excludes: parsed.excludes,
    scopes: parsed.scopes,
    projectIds: parsed.projectIds ? [...parsed.projectIds].sort((a, b) => a - b) : null,
    projectNames: parsed.projectNames ? [...parsed.projectNames].sort() : null,
    sessionId: parsed.sessionId,
    sessionTitle: parsed.sessionTitle,
  });
}

function fingerprintOf(mode: string, key: string): string {
  return createHash('sha256').update(`${mode}\0${key}`).digest('hex').slice(0, 16);
}

function approxBytes(item: unknown): number {
  if (typeof item === 'string') return item.length * 2;
  if (item && typeof item === 'object') {
    let n = 0;
    for (const v of Object.values(item as Record<string, unknown>)) {
      if (typeof v === 'string') n += v.length * 2;
      else n += 16;
    }
    return n;
  }
  return 16;
}

function notify(g: GroupState): void {
  for (const fn of [...g.listeners]) fn();
}

function waitForChange(g: GroupState, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      g.listeners.delete(onChange);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const onChange = (): void => done();
    g.listeners.add(onChange);
    timer = setTimeout(done, timeoutMs);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function finishGroup(g: GroupState, opts?: { truncated?: boolean }): void {
  if (g.done) return;
  g.done = true;
  if (opts?.truncated) g.truncated = true;
  notify(g);
}

function failGroup(g: GroupState, err: unknown): void {
  if (g.done) return;
  g.error = err instanceof Error ? err.message : String(err);
  g.done = true;
  notify(g);
}

export class SearchSessionManager {
  private sessions = new Map<string, SearchSession>();
  private byId = new Map<string, SearchSession>();
  private seq = 0;

  async searchGroup<T>(opts: {
    q: string;
    parsed: ParsedQuery;
    group: SearchGroup;
    mode: 'group' | 'aggregate';
    cursor: string | null;
    limit: number;
    budgetMs: number;
    signal?: AbortSignal;
    runner: GroupRunner<T>;
  }): Promise<GroupPage<T>> {
    this.prune();
    const scopeKey = scopeKeyOf();
    const key = `${opts.mode}\0${scopeKey}\0${queryKeyOf(opts.parsed)}`;
    const qf = fingerprintOf(opts.mode, key);

    let session: SearchSession;
    let offset = 0;
    if (opts.cursor) {
      const c = decodeCursor(opts.cursor);
      if (!c || c.qf !== qf || c.g !== opts.group) throw new CursorExpiredError();
      const found = this.byId.get(c.sid);
      if (!found || found.qf !== qf) throw new CursorExpiredError();
      session = found;
      offset = c.o;
    } else {
      const existing = this.sessions.get(key);
      if (existing) {
        session = existing;
      } else {
        session = this.createSession(key, qf);
      }
    }
    this.touch(session);

    let g = session.groups[opts.group] as GroupState<T> | undefined;
    if (!g) {
      g = this.createGroup<T>();
      session.groups[opts.group] = g as GroupState;
      this.startGroup(session, g, opts.runner);
    }

    session.waiters++;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    try {
      const deadline = Date.now() + opts.budgetMs;
      while (!opts.signal?.aborted) {
        if (g.error) break;
        if (g.done) break;
        if (g.items.length >= offset + opts.limit) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await waitForChange(g as GroupState, remaining, opts.signal);
      }
      if (opts.signal?.aborted) throw new SearchAbortedError();
      if (g.error) throw new Error(g.error);

      const slice = g.items.slice(offset, offset + opts.limit);
      const pending = !g.done && !g.truncated;
      const hasMore = g.items.length > offset + opts.limit || (pending && !g.truncated);
      const nextOffset = offset + slice.length;
      const nextCursor = hasMore
        ? encodeCursor({ v: 1, sid: session.id, g: opts.group, o: nextOffset, qf })
        : null;
      const total = g.total ?? (g.done && !g.truncated ? g.items.length : null);
      if (slice.length > 0 || pending) session.delivered = true;
      return {
        searchId: session.id,
        items: slice,
        page: {
          hasMore,
          nextCursor,
          nextOffset,
          total,
          truncated: g.truncated,
          pending,
          skippedProjects: g.skippedProjects,
        },
      };
    } finally {
      session.waiters--;
      if (session.waiters <= 0) {
        session.waiters = 0;
        if (!session.delivered) {
          session.idleTimer = setTimeout(() => {
            if (session.waiters === 0 && !session.delivered) this.evict(session);
          }, IDLE_ABORT_MS);
          session.idleTimer.unref?.();
        }
      }
    }
  }

  private createSession(key: string, qf: string): SearchSession {
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.values().next().value as SearchSession | undefined;
      if (!oldest) break;
      this.evict(oldest);
    }
    const session: SearchSession = {
      id: `s${++this.seq}`,
      key,
      qf,
      createdAt: Date.now(),
      lastAccessAt: Date.now(),
      delivered: false,
      bytes: 0,
      waiters: 0,
      idleTimer: null,
      groups: {},
    };
    this.sessions.set(key, session);
    this.byId.set(session.id, session);
    return session;
  }

  private createGroup<T>(): GroupState<T> {
    return {
      items: [],
      done: false,
      truncated: false,
      error: null,
      total: null,
      skippedProjects: 0,
      bytes: 0,
      abort: new AbortController(),
      started: false,
      listeners: new Set(),
    };
  }

  private startGroup<T>(session: SearchSession, g: GroupState<T>, runner: GroupRunner<T>): void {
    if (g.started) return;
    g.started = true;
    const sink: GroupSink<T> = {
      get signal() {
        return g.abort.signal;
      },
      cap: MAX_GROUP_ITEMS,
      push: (item) => {
        if (g.done || g.abort.signal.aborted) return false;
        if (g.items.length >= MAX_GROUP_ITEMS) {
          g.truncated = true;
          finishGroup(g as GroupState);
          g.abort.abort();
          return false;
        }
        g.items.push(item);
        const size = approxBytes(item);
        g.bytes += size;
        session.bytes += size;
        if (session.bytes > MAX_SESSION_BYTES) {
          this.abortSession(session);
          return false;
        }
        notify(g as GroupState);
        return true;
      },
      setTotal: (total) => {
        g.total = total;
      },
      setSkippedProjects: (count) => {
        g.skippedProjects = count;
      },
      finish: (opts) => finishGroup(g as GroupState, opts),
    };
    Promise.resolve()
      .then(() => runner(sink))
      .then(
        () => finishGroup(g as GroupState),
        (err) => failGroup(g as GroupState, err),
      );
  }

  private abortSession(session: SearchSession): void {
    for (const g of Object.values(session.groups)) {
      if (!g) continue;
      g.truncated = true;
      finishGroup(g);
      g.abort.abort();
    }
  }

  private touch(session: SearchSession): void {
    session.lastAccessAt = Date.now();
    this.sessions.delete(session.key);
    this.sessions.set(session.key, session);
  }

  private prune(): void {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (now - session.lastAccessAt > SESSION_TTL_MS) this.evict(session);
    }
  }

  private evict(session: SearchSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    for (const g of Object.values(session.groups)) {
      if (g) g.abort.abort();
    }
    this.sessions.delete(session.key);
    this.byId.delete(session.id);
  }
}

const managers = new WeakMap<object, SearchSessionManager>();

export function searchSessionManagerFor(owner: object): SearchSessionManager {
  let m = managers.get(owner);
  if (!m) {
    m = new SearchSessionManager();
    managers.set(owner, m);
  }
  return m;
}
