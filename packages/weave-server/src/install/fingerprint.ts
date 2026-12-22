import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { McpServerConfig } from './installer.js';

/**
 * Content fingerprinting for update detection.
 *
 * An installed asset is "outdated" when its content hash diverges from its
 * library source's content hash. Trees are fingerprinted as a manifest of
 * per-file sha256 + stamps (size, mtime_ns); the tree hash is derived from the
 * sorted manifest. A persisted manifest in the cache dir lets the daemon reuse
 * unchanged file hashes across calls and restarts, only reading files whose
 * stamp changed. Scans run in a dedicated worker using sync fs so big trees
 * never occupy the main thread or the shared libuv fs threadpool.
 */

/** A skill source directory is never rehash-relevant if it is a sidecar. */
const SKIP_NAMES = new Set(['.weave', '.git', 'node_modules']);

/** Bump when the manifest hash algorithm changes (persisted stores rebuild). */
const TREE_HASH_VERSION = 2;

export interface FingerprintCacheEntry {
  /** Max mtime (ms) across all files in the tree when this hash was computed. */
  maxMtime: number;
  hash: string;
}

export interface TreeScanStats {
  files: number;
  hashed: number;
  reused: number;
  durationMs: number;
}

interface FingerprintFileRow {
  rel: string;
  size: number;
  mtimeNs: string;
  hash: string;
}

export interface FingerprintCacheOptions {
  /** Persistent manifest SQLite path for non-project roots; omitted = in-memory only. */
  storePath?: string;
  /** Run tree scans in a dedicated worker thread (sync fs, isolated from HTTP/libuv pool). */
  worker?: boolean;
  /** Reuse a validated root hash for this long unless invalidated; 0 = validate every get. */
  freshMs?: number;
  /** Per-scan stats hook (observability + tests). */
  onScan?: (root: string, stats: TreeScanStats) => void;
}

export interface FingerprintGetOptions {
  /** Project owning this root: persist under `<project>/.weave/cache/` when possible. */
  projectRoot?: string;
}

function isUncPath(p: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(p) || /^\/\/[^/]+\/[^/]+/.test(p);
}

/** Project-local store path; null when `.weave` is absent / UNC / unwritable. */
function projectLocalFingerprintStorePath(projectRoot: string): string | null {
  if (isUncPath(projectRoot)) return null;
  const weaveDir = path.join(projectRoot, '.weave');
  if (!existsSync(weaveDir)) return null;
  const dir = path.join(weaveDir, 'cache');
  try {
    mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-probe-${process.pid}`);
    writeFileSync(probe, '');
    unlinkSync(probe);
  } catch {
    return null;
  }
  return path.join(dir, 'fingerprint-index.sqlite');
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function compareRel(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function treeHashOf(rows: readonly { rel: string; hash: string }[]): string {
  const sorted = [...rows].sort((a, b) => compareRel(a.rel, b.rel));
  const h = createHash('sha256');
  h.update(`weave-tree-v${TREE_HASH_VERSION}\0`);
  for (const r of sorted) {
    h.update(r.rel);
    h.update('\0');
    h.update(r.hash);
    h.update('\0');
  }
  return h.digest('hex');
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Recursively hash a directory tree. The digest is stable: files are sorted by
 * their relative path, each contributes its own sha256, and the tree hash is
 * derived from that sorted manifest. Empty / missing directories hash to a
 * constant.
 */
export async function hashSkillDir(dir: string, skipNames: Set<string> = SKIP_NAMES): Promise<string> {
  const files: { rel: string; abs: string }[] = [];
  await collect(dir, dir, files, skipNames);
  const hashes = await mapLimit(files, 8, async (f) => {
    try {
      return { rel: f.rel, hash: sha256Hex(await readFile(f.abs)) };
    } catch {
      return null; // vanished between collect and read — skip
    }
  });
  return treeHashOf(hashes.filter((h): h is { rel: string; hash: string } => h !== null));
}

async function collect(
  root: string,
  dir: string,
  out: { rel: string; abs: string }[],
  skipNames: Set<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const nested: Promise<void>[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.') && skipNames.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skipNames.has(e.name)) nested.push(collect(root, abs, out, skipNames));
    } else if (e.isFile()) {
      out.push({ rel: path.relative(root, abs).replace(/\\/g, '/'), abs });
    }
  }
  await Promise.all(nested);
}

function collectSync(
  root: string,
  dir: string,
  out: { rel: string; abs: string }[],
  skipNames: Set<string>,
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') && skipNames.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skipNames.has(e.name)) collectSync(root, abs, out, skipNames);
    } else if (e.isFile()) {
      out.push({ rel: path.relative(root, abs).replace(/\\/g, '/'), abs });
    }
  }
}

async function scanTree(
  root: string,
  skipNames: Set<string>,
  previous?: ReadonlyMap<string, FingerprintFileRow>,
): Promise<{ hash: string; files: FingerprintFileRow[]; stats: TreeScanStats }> {
  const started = Date.now();
  const found: { rel: string; abs: string }[] = [];
  collectSync(root, root, found, skipNames);
  let hashed = 0;
  let reused = 0;
  // Bounded fan-out: shallow queue so the scan shares fs threads with HTTP
  // without flooding libuv's pool; the worker keeps the main event loop free.
  const results = await mapLimit(found, 8, async (f): Promise<FingerprintFileRow | null> => {
    let st;
    try {
      st = await stat(f.abs, { bigint: true });
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    const size = Number(st.size);
    const mtimeNs = st.mtimeNs.toString();
    const prev = previous?.get(f.rel);
    if (prev && prev.size === size && prev.mtimeNs === mtimeNs) {
      reused++;
      return { rel: f.rel, size, mtimeNs, hash: prev.hash };
    }
    let content: Buffer;
    try {
      content = await readFile(f.abs);
    } catch {
      return null;
    }
    hashed++;
    return { rel: f.rel, size, mtimeNs, hash: sha256Hex(content) };
  });
  const files = results.filter((r): r is FingerprintFileRow => r !== null);
  return {
    hash: treeHashOf(files),
    files,
    stats: { files: files.length, hashed, reused, durationMs: Date.now() - started },
  };
}

/**
 * Max mtime (ms) across all files in a tree — kept for callers that only need a
 * cheap freshness signal. File stats run with bounded concurrency so a large
 * tree cannot flood the libuv threadpool.
 */
export async function maxMtimeDir(dir: string, skipNames: Set<string> = SKIP_NAMES): Promise<number> {
  const files: { rel: string; abs: string }[] = [];
  await collect(dir, dir, files, skipNames);
  if (files.length === 0) return 0;
  const times = await mapLimit(files, 32, async (f) => {
    try {
      return (await stat(f.abs)).mtimeMs;
    } catch {
      return 0; // vanished — ignore
    }
  });
  return times.reduce((a, b) => Math.max(a, b), 0);
}

/** Stable hash of an MCP server config (sorted keys → JSON → sha256). */
export function hashMcpConfig(config: McpServerConfig): string {
  return createHash('sha256')
    .update(JSON.stringify(stableObj(config)))
    .digest('hex');
}

/** Hash a single file's content (sha256); missing files hash to a constant. */
export async function hashFile(file: string): Promise<string> {
  try {
    const content = await readFile(file);
    return sha256Hex(content);
  } catch {
    return 'missing';
  }
}

function stableObj(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stableObj);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = stableObj((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

const MANIFEST_SCHEMA = `
CREATE TABLE IF NOT EXISTS roots (
  root TEXT PRIMARY KEY,
  tree_hash TEXT NOT NULL,
  scanned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  root TEXT NOT NULL,
  rel TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ns TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (root, rel)
) WITHOUT ROWID;
`;

function openManifestDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (dbPath !== ':memory:') db.exec('PRAGMA synchronous = OFF');
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const ver = row?.user_version ?? 0;
    if (ver !== 0 && ver !== TREE_HASH_VERSION) {
      db.exec('DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS roots;');
    }
    db.exec(MANIFEST_SCHEMA);
    db.exec(`PRAGMA user_version = ${TREE_HASH_VERSION}`);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    throw err;
  }
}

class ManifestStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
    try {
      this.db = openManifestDb(dbPath);
    } catch (err) {
      if (dbPath === ':memory:') throw err;
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        try {
          rmSync(`${dbPath}${suffix}`, { force: true });
        } catch {
          /* best-effort cache discard */
        }
      }
      this.db = openManifestDb(dbPath);
    }
  }

  load(root: string): { hash: string; files: Map<string, FingerprintFileRow> } | null {
    const rootRow = this.db
      .prepare('SELECT tree_hash FROM roots WHERE root = ?')
      .get(root) as { tree_hash: string } | undefined;
    if (!rootRow) return null;
    const rows = this.db
      .prepare('SELECT rel, size, mtime_ns, hash FROM files WHERE root = ?')
      .all(root) as Array<{ rel: string; size: number; mtime_ns: string; hash: string }>;
    const files = new Map<string, FingerprintFileRow>();
    for (const r of rows) {
      files.set(r.rel, { rel: r.rel, size: r.size, mtimeNs: r.mtime_ns, hash: r.hash });
    }
    return { hash: rootRow.tree_hash, files };
  }

  save(
    root: string,
    treeHash: string,
    previous: ReadonlyMap<string, FingerprintFileRow>,
    next: readonly FingerprintFileRow[],
  ): void {
    const nextMap = new Map(next.map((f) => [f.rel, f]));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upsert = this.db.prepare(
        `INSERT INTO files (root, rel, size, mtime_ns, hash) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(root, rel) DO UPDATE SET
           size = excluded.size, mtime_ns = excluded.mtime_ns, hash = excluded.hash`,
      );
      const del = this.db.prepare('DELETE FROM files WHERE root = ? AND rel = ?');
      for (const f of next) {
        const old = previous.get(f.rel);
        if (!old || old.size !== f.size || old.mtimeNs !== f.mtimeNs || old.hash !== f.hash) {
          upsert.run(root, f.rel, f.size, f.mtimeNs, f.hash);
        }
      }
      for (const rel of previous.keys()) {
        if (!nextMap.has(rel)) del.run(root, rel);
      }
      this.db
        .prepare(
          `INSERT INTO roots (root, tree_hash, scanned_at) VALUES (?, ?, ?)
           ON CONFLICT(root) DO UPDATE SET tree_hash = excluded.tree_hash, scanned_at = excluded.scanned_at`,
        )
        .run(root, treeHash, Date.now());
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  clear(): void {
    this.db.exec('DELETE FROM files; DELETE FROM roots;');
  }

  close(): void {
    this.db.close();
  }
}

/** Strictly local (sync fs) manifest engine — runs in-process in tests/worker. */
class LocalFingerprintEngine {
  private readonly store: ManifestStore | null;
  private readonly memory = new Map<string, { hash: string; files: Map<string, FingerprintFileRow> }>();

  constructor(storePath?: string) {
    this.store = storePath ? new ManifestStore(storePath) : null;
  }

  async scan(dir: string): Promise<{ hash: string; stats: TreeScanStats }> {
    let root: string;
    try {
      root = realpathSync(dir);
    } catch {
      root = path.resolve(dir);
    }
    let entry = this.memory.get(root);
    if (!entry && this.store) {
      try {
        entry = this.store.load(root) ?? undefined;
      } catch {
        entry = undefined;
      }
    }
    const result = await scanTree(root, SKIP_NAMES, entry?.files);
    this.memory.set(root, { hash: result.hash, files: new Map(result.files.map((f) => [f.rel, f])) });
    if (this.store) {
      try {
        this.store.save(root, result.hash, entry?.files ?? new Map(), result.files);
      } catch {
        /* cache persistence is best-effort; in-memory result still valid */
      }
    }
    return { hash: result.hash, stats: result.stats };
  }

  clear(): void {
    this.memory.clear();
    this.store?.clear();
  }

  close(): void {
    this.store?.close();
  }
}

interface FingerprintWorkerRequest {
  id: number;
  type: 'get' | 'clear';
  root?: string;
  storePath?: string;
}

interface FingerprintWorkerResponse {
  id: number;
  hash?: string;
  stats?: TreeScanStats;
  ok?: boolean;
  error?: string;
}

interface FingerprintWorkerData {
  fingerprintWorker?: boolean;
  storePath?: string;
}

function withinOrEqual(parent: string, child: string): boolean {
  const a = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const b = process.platform === 'win32' ? child.toLowerCase() : child;
  if (a === b) return true;
  const prefix = a.endsWith(path.sep) ? a : a + path.sep;
  return b.startsWith(prefix);
}

/**
 * LRU-ish in-memory/persistent cache for directory hashes. A root is reused
 * while its manifest stamps are unchanged; concurrent calls for the same root
 * coalesce into one validation.
 */
export class FingerprintCache {
  private readonly recent = new Map<string, { hash: string; at: number }>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly pathAliases = new Map<string, string>();
  private readonly knownRoots = new Map<string, Set<string>>();
  private readonly generations = new Map<string, number>();
  private readonly fileCache = new Map<string, FingerprintCacheEntry>();
  private readonly freshMs: number;
  private readonly useWorker: boolean;
  private readonly storePath?: string;
  private readonly onScan?: (root: string, stats: TreeScanStats) => void;
  private readonly projectStorePaths = new Map<string, string | undefined>();
  private readonly localEngines = new Map<string, LocalFingerprintEngine>();
  private worker: Worker | null = null;
  private workerPending = new Map<
    number,
    { resolve: (r: { hash: string; stats: TreeScanStats }) => void; reject: (e: Error) => void }
  >();
  private nextWorkerId = 1;

  constructor(options: FingerprintCacheOptions = {}) {
    this.storePath = options.storePath;
    this.useWorker = options.worker === true;
    this.freshMs = options.freshMs ?? 0;
    this.onScan = options.onScan;
  }

  /** Get the hash for `dir`, revalidating only when stale or invalidated. */
  async get(dir: string, opts?: FingerprintGetOptions): Promise<string> {
    const rawResolved = path.resolve(dir);
    let canonical: string;
    try {
      canonical = realpathSync(dir);
    } catch {
      canonical = rawResolved;
    }
    this.rememberRoot(rawResolved, canonical);
    const cached = this.recent.get(canonical);
    if (cached && this.freshMs > 0 && Date.now() - cached.at < this.freshMs) return cached.hash;
    const existing = this.inflight.get(canonical);
    if (existing) return existing;
    const gen = this.generations.get(canonical) ?? 0;
    const storePath = opts?.projectRoot ? this.projectStorePathFor(opts.projectRoot) : this.storePath;
    let pending!: Promise<string>;
    pending = this.compute(canonical, gen, storePath).finally(() => {
      if (this.inflight.get(canonical) === pending) this.inflight.delete(canonical);
    });
    this.inflight.set(canonical, pending);
    return pending;
  }

  private projectStorePathFor(projectRoot: string): string | undefined {
    if (!this.storePath) return undefined;
    let canonicalProject: string;
    try {
      canonicalProject = realpathSync(projectRoot);
    } catch {
      canonicalProject = path.resolve(projectRoot);
    }
    const key = process.platform === 'win32' ? canonicalProject.toLowerCase() : canonicalProject;
    if (this.projectStorePaths.has(key)) return this.projectStorePaths.get(key);
    const local = projectLocalFingerprintStorePath(canonicalProject);
    const store =
      local ??
      path.join(
        path.dirname(this.storePath),
        'fingerprint-projects',
        `${createHash('sha256').update(key).digest('hex').slice(0, 16)}.sqlite`,
      );
    this.projectStorePaths.set(key, store);
    return store;
  }

  private async compute(canonical: string, gen: number, storePath?: string): Promise<string> {
    let result: { hash: string; stats: TreeScanStats };
    if (this.useWorker) {
      result = await this.requestWorker({ type: 'get', root: canonical, storePath });
    } else {
      const key = storePath ?? '';
      let engine = this.localEngines.get(key);
      if (!engine) {
        engine = new LocalFingerprintEngine(storePath);
        this.localEngines.set(key, engine);
      }
      result = await engine.scan(canonical);
    }
    if ((this.generations.get(canonical) ?? 0) === gen) {
      this.recent.set(canonical, { hash: result.hash, at: Date.now() });
    }
    this.onScan?.(canonical, result.stats);
    return result.hash;
  }

  private rememberRoot(rawResolved: string, canonical: string): void {
    const old = this.pathAliases.get(rawResolved);
    if (old && old !== canonical) this.knownRoots.get(old)?.delete(rawResolved);
    this.pathAliases.set(rawResolved, canonical);
    this.pathAliases.set(canonical, canonical);
    let origins = this.knownRoots.get(canonical);
    if (!origins) {
      origins = new Set();
      this.knownRoots.set(canonical, origins);
    }
    origins.add(rawResolved);
    origins.add(canonical);
  }

  /** Get the hash for a single `file`, recomputing only when its mtime changed. */
  async getFile(file: string): Promise<string> {
    let mtime: number;
    try {
      mtime = (await stat(file)).mtimeMs;
    } catch {
      return 'missing';
    }
    const cached = this.fileCache.get(file);
    if (cached && cached.maxMtime === mtime) return cached.hash;
    const hash = await hashFile(file);
    this.fileCache.set(file, { maxMtime: mtime, hash });
    return hash;
  }

  /** Force-drop an entry (e.g. after a known write to the directory). */
  invalidate(dir: string): void {
    this.invalidatePath(dir);
  }

  /** Invalidate any known root containing (or inside) the given path. */
  invalidatePath(p: string): void {
    const resolved = path.resolve(p);
    for (const [canonical, origins] of this.knownRoots) {
      let hit = withinOrEqual(canonical, resolved) || withinOrEqual(resolved, canonical);
      if (!hit) {
        for (const origin of origins) {
          if (withinOrEqual(origin, resolved) || withinOrEqual(resolved, origin)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) this.invalidateCanonical(canonical);
    }
  }

  private invalidateCanonical(canonical: string): void {
    this.generations.set(canonical, (this.generations.get(canonical) ?? 0) + 1);
    this.recent.delete(canonical);
  }

  clear(): void {
    this.recent.clear();
    this.pathAliases.clear();
    this.knownRoots.clear();
    this.generations.clear();
    this.fileCache.clear();
    for (const engine of this.localEngines.values()) engine.clear();
    if (this.worker) void this.requestWorker({ type: 'clear' }).catch(() => {});
  }

  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    for (const p of this.workerPending.values()) p.reject(new Error('fingerprint cache closed'));
    this.workerPending.clear();
    for (const engine of this.localEngines.values()) engine.close();
    this.localEngines.clear();
    this.recent.clear();
    this.inflight.clear();
    this.pathAliases.clear();
    this.knownRoots.clear();
    this.fileCache.clear();
    if (worker) await worker.terminate();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { fingerprintWorker: true, storePath: this.storePath },
      name: 'weave-fingerprint-indexer',
    });
    worker.on('message', (msg: FingerprintWorkerResponse) => {
      const pending = this.workerPending.get(msg.id);
      if (!pending) return;
      this.workerPending.delete(msg.id);
      if (msg.error !== undefined) pending.reject(new Error(msg.error));
      else {
        pending.resolve({
          hash: msg.hash ?? '',
          stats: msg.stats ?? { files: 0, hashed: 0, reused: 0, durationMs: 0 },
        });
      }
    });
    const fail = (err: Error): void => {
      for (const p of this.workerPending.values()) p.reject(err);
      this.workerPending.clear();
      if (this.worker === worker) this.worker = null;
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (code !== 0) fail(new Error(`fingerprint worker exited with code ${code}`));
      else if (this.worker === worker) this.worker = null;
    });
    this.worker = worker;
    return worker;
  }

  private requestWorker(req: Omit<FingerprintWorkerRequest, 'id'>): Promise<{ hash: string; stats: TreeScanStats }> {
    const worker = this.ensureWorker();
    const id = this.nextWorkerId++;
    return new Promise((resolve, reject) => {
      this.workerPending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, ...req });
      } catch (err) {
        this.workerPending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

if (!isMainThread && (workerData as FingerprintWorkerData | undefined)?.fingerprintWorker === true) {
  const engines = new Map<string, LocalFingerprintEngine>();
  const engineFor = (storePath?: string): LocalFingerprintEngine => {
    const key = storePath ?? '';
    let engine = engines.get(key);
    if (!engine) {
      engine = new LocalFingerprintEngine(storePath);
      engines.set(key, engine);
    }
    return engine;
  };
  let chain: Promise<void> = Promise.resolve();
  parentPort?.on('message', (msg: FingerprintWorkerRequest) => {
    if (!msg || typeof msg.id !== 'number') return;
    chain = chain.then(async () => {
      try {
        if (msg.type === 'get') {
          const result = await engineFor(msg.storePath).scan(msg.root ?? '');
          parentPort?.postMessage({ id: msg.id, hash: result.hash, stats: result.stats });
        } else if (msg.type === 'clear') {
          for (const engine of engines.values()) engine.clear();
          parentPort?.postMessage({ id: msg.id, ok: true });
        }
      } catch (err) {
        parentPort?.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}
