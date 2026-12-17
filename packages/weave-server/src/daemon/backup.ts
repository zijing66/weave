import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getBackupsDir, getDataRoot, getUploadsDir } from '../db/paths.js';
import { SCHEMA_VERSION } from '../db/db.js';
import { marketDir } from '../market/manifest.js';
import { WEAVE_VERSION } from '../version.js';
import { defaultWorktreeGitExec, type WorktreeGitExec } from './worktree.js';
import { readDaemonSettings } from './settings.js';
import {
  BACKUP_TABLES,
  HISTORY_TABLES,
  stampOf,
  tarGzip,
  untarEntries,
  type BackupManifest,
  type BackupProgress,
  type BackupResult,
  type BackupStatus,
  type TarEntry,
} from './backup-archive.js';

export {
  BACKUP_TABLES,
  HISTORY_TABLES,
  stampOf,
  untarEntries,
  type BackupManifest,
  type BackupProgress,
  type BackupResult,
  type BackupStatus,
} from './backup-archive.js';
export {
  applyPendingRestore,
  clearPendingRestore,
  readPendingRestore,
  writePendingRestore,
  type PendingRestore,
} from './backup-restore.js';

/**
 * 每日自动备份（配置面）：打包 = DB 白名单表（NDJSON）+ market 各仓的 git
 * 管理文件（`git ls-files`，未跟踪/被忽略的不进——保证干净仓）+ manifest。
 * 历史会话域（hook_events/sessions/side_questions/event_images + uploads 目录）
 * 勾了 includeHistory 才随包（气泡与图同进同退）。
 * 包落 `<cache>/backups/weave-backup-<时刻>.tar.gz`（getBackupsDir，可弃语义），滚动保留 7 天。
 *
 * 不新增依赖：tar 头手写（ustar），gzip 用 node:zlib 一次缓冲——默认包
 * （配置面 + market 干净仓）量级在几十 MB 内；includeHistory 的 DB 行与
 * uploads 图在收集阶段就是分条目缓冲，整包明文峰值 ≈ 包内容量。
 */

/** 备份保留天数（滚动删除更旧的包）。 */
export const BACKUP_RETENTION_DAYS = 7;

// --- 进度估算 ----------------------------------------------------------------

/**
 * 字节权重进度表：总字节先按各阶段体量预丈量（表行数×均行宽 + market 仓
 * HEAD 树大小 + uploads 目录和），收集时按已收字节推进；ETA 用滑动窗口
 * 速率外推，样本 <2 拍为 null。**只求量级正确**（全屏 loading 显示「约剩
 * N 秒」），不做精确计量。
 */
class ProgressEstimator {
  private totalBytes = 1;
  private doneBytes = 0;
  private lastReportAt = 0;
  private readonly samples: Array<{ at: number; done: number }> = [];

  constructor(
    private readonly onProgress: (p: BackupProgress) => void,
    private readonly phase: BackupProgress['phase'] = 'tables',
  ) {}

  planTotal(bytes: number): void {
    this.totalBytes = Math.max(1, bytes);
  }

  add(bytes: number): void {
    this.doneBytes += bytes;
    const now = Date.now();
    if (now - this.lastReportAt < 5000) return;
    this.lastReportAt = now;
    this.samples.push({ at: now, done: this.doneBytes });
    if (this.samples.length > 20) this.samples.shift();
    const ratio = Math.min(0.99, this.doneBytes / this.totalBytes);
    let etaSeconds: number | null = null;
    if (this.samples.length >= 2) {
      const first = this.samples[0]!;
      const rate = (this.doneBytes - first.done) / Math.max(1, now - first.at); // bytes/ms
      if (rate > 0) etaSeconds = Math.round(((this.totalBytes - this.doneBytes) / rate) / 1000);
    }
    this.onProgress({ phase: this.phase, ratio, etaSeconds });
  }
}

// --- 引擎 --------------------------------------------------------------------

export interface BackupDeps {
  db: DatabaseSync;
  /** git 调用缝（测试注入）；缺省与 worktree 同一默认实现。 */
  exec?: WorktreeGitExec;
  /** 数据根覆盖（测试）；缺省 getDataRoot()。 */
  dataRoot?: string;
  now?: () => Date;
  /** 进度回调（引擎在阶段推进与字节进账时调用）。 */
  onProgress?: (p: BackupProgress) => void;
  /** 状态变动（起跑/进度/收尾）：装配处借此推 push 帧，前端不必轮询 status。 */
  onChange?: () => void;
}

export class BackupEngine {
  private running = false;
  private startedAt: string | null = null;
  private progress: BackupProgress | null = null;
  private lastResult: BackupResult | null = null;
  private lastError: string | null = null;
  private readonly exec: WorktreeGitExec;
  private readonly now: () => Date;

  constructor(private readonly deps: BackupDeps) {
    this.exec = deps.exec ?? defaultWorktreeGitExec;
    this.now = deps.now ?? (() => new Date());
  }

  get status(): BackupStatus {
    return {
      running: this.running,
      startedAt: this.startedAt,
      progress: this.progress,
      lastResult: this.lastResult,
      lastError: this.lastError,
    };
  }

  /** 跑一轮备份；并发重入直接拒绝（返回 null，调度器不会重叠触发）。 */
  async run(includeHistory: boolean): Promise<BackupResult | null> {
    if (this.running) return null;
    this.running = true;
    this.lastError = null;
    this.startedAt = this.now().toISOString();
    this.deps.onChange?.();
    try {
      const result = await this.pack(includeHistory);
      this.lastResult = result;
      return result;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      return null;
    } finally {
      this.running = false;
      this.progress = null;
      this.deps.onChange?.();
    }
  }

  /** 读包的 manifest（无效包返回 null——还原前先验，不盲覆）。 */
  async readManifest(file: string): Promise<BackupManifest | null> {
    try {
      const buf = await readFile(file);
      for (const entry of untarEntries(buf)) {
        if (entry.name === 'manifest.json') {
          const m = JSON.parse(entry.data.toString('utf8')) as BackupManifest;
          return m.kind === 'weave-backup' ? m : null;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private report(p: BackupProgress): void {
    this.progress = p;
    this.deps.onProgress?.(p);
    this.deps.onChange?.();
  }

  private async pack(includeHistory: boolean): Promise<BackupResult> {
    const started = Date.now();
    const dataRoot = this.deps.dataRoot ?? getDataRoot();
    const tables = includeHistory ? [...BACKUP_TABLES, ...HISTORY_TABLES] : [...BACKUP_TABLES];
    const entries: TarEntry[] = [];
    const mtime = this.now();

    // ① 丈量总量（表行数×均宽 + market 仓大小 + uploads 和）——只求量级
    const estimator = new ProgressEstimator((p) => this.report(p));
    let planned = 0;
    for (const table of tables) {
      if (tableExists(this.deps.db, table)) planned += rowBytesOf(this.deps.db, table);
    }
    const marketRepos = await listMarketRepos(dataRoot);
    for (const repo of marketRepos) planned += await dirBytes(repo.dir);
    if (includeHistory) planned += await dirBytes(getUploadsDir(dataRoot));
    estimator.planTotal(planned);

    // ② DB 表 → NDJSON 条目（表不存在=旧库未建，如实缺席不废整包——manifest 不记它）
    let tableRows = 0;
    for (const table of tables) {
      if (!tableExists(this.deps.db, table)) continue;
      const rows = this.deps.db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
      const ndjson = rows.map((r) => JSON.stringify(r)).join('\n');
      if (ndjson.length > 0) entries.push({ name: `db/${table}.ndjson`, data: Buffer.from(ndjson, 'utf8'), mtime });
      tableRows += rows.length;
      estimator.add(rowBytesOf(this.deps.db, table));
    }

    // ③ market 仓：只收 git 管理的文件（`git ls-files`；非 git 仓如实记 skipped）
    let marketCount = 0;
    let marketSkipped = 0;
    for (const repo of marketRepos) {
      const files = await gitTrackedFiles(repo.dir, this.exec);
      if (files == null) {
        marketSkipped++;
        continue;
      }
      marketCount++;
      for (const rel of files) {
        try {
          const data = await readFile(path.join(repo.dir, rel));
          entries.push({ name: `market/${repo.id}/${rel.replaceAll('\\', '/')}`, data, mtime });
          estimator.add(data.length);
        } catch {
          // ls-files 给了但读不到（rm 后未 commit）：跳过单文件，不废整包
        }
      }
    }

    // ④ uploads（includeHistory 才有；与气泡同进同退）
    if (includeHistory) {
      const uploadsDir = getUploadsDir(dataRoot);
      let files: string[] = [];
      try {
        files = await readdir(uploadsDir);
      } catch {
        // 目录还没有 = 没传过图
      }
      for (const name of files) {
        try {
          const data = await readFile(path.join(uploadsDir, name));
          entries.push({ name: `uploads/${name}`, data, mtime });
          estimator.add(data.length);
        } catch {
          // 读不到跳过
        }
      }
    }

    // ⑤ manifest + 收尾
    this.report({ phase: 'finalize', ratio: 0.99, etaSeconds: 0 });
    const manifest = {
      kind: 'weave-backup',
      version: WEAVE_VERSION,
      schemaVersion: SCHEMA_VERSION,
      createdAt: mtime.toISOString(),
      includeHistory,
      tables: Object.fromEntries(
        tables.filter((t) => tableExists(this.deps.db, t)).map((t) => [t, countRows(this.deps.db, t)]),
      ),
      market: { repos: marketCount, skipped: marketSkipped },
    };
    entries.push({
      name: 'manifest.json',
      data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
      mtime,
    });

    // 无参 = 全局 cache 根（<configDir>/weave/cache/backups）——传 dataRoot 会
    // 再拼一层落 <data>/cache/backups，与包清单的读取目录（getBackupsDir()）错开。
    const backupsDir = getBackupsDir();
    await mkdir(backupsDir, { recursive: true });
    const stamp = stampOf(mtime);
    const file = path.join(backupsDir, `weave-backup-${stamp}.tar.gz`);
    await writeFile(file, tarGzip(entries), { mode: 0o600 });
    const bytes = (await stat(file)).size;
    const settings = await readDaemonSettings();
    await pruneOldBackups(backupsDir, this.now(), settings.backup?.retentionDays ?? BACKUP_RETENTION_DAYS);
    return {
      file,
      bytes,
      durationMs: Date.now() - started,
      tables: tableRows,
      marketRepos: marketCount,
      marketSkipped,
    };
  }
}

// --- 辅助 --------------------------------------------------------------------

/** 表总字节估算（dbstat 精确值代价高，配置面量级用 COUNT×均宽足够）。 */
function rowBytesOf(db: DatabaseSync, table: string): number {
  const n = countRows(db, table);
  return n * 256; // 均行宽经验值（config 行多在 100B~1KB）
}

function countRows(db: DatabaseSync, table: string): number {
  const r = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
  return r?.n ?? 0;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const r = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
    .get(table) as { name?: string } | undefined;
  return r?.name === table;
}

interface MarketRepo {
  id: string;
  dir: string;
}

/** market 根下的仓目录（一层；`.weave-scans` 等点开头的工作目录跳过）。 */
async function listMarketRepos(dataRoot: string): Promise<MarketRepo[]> {
  const root = marketDir(dataRoot);
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => !n.startsWith('.'))
    .map((id) => ({ id, dir: path.join(root, id) }));
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  let list: import('node:fs').Dirent[] = [];
  try {
    list = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirBytes(p);
    else {
      try {
        total += (await stat(p)).size;
      } catch {
        // 读不到不计
      }
    }
  }
  return total;
}

/** 滚动保留：删除超过保留期的旧备份包（按文件名时刻戳判，不靠 mtime）。 */
export async function pruneOldBackups(
  backupsDir: string,
  now: Date,
  retentionDays: number = BACKUP_RETENTION_DAYS,
): Promise<number> {
  let names: string[] = [];
  try {
    names = await readdir(backupsDir);
  } catch {
    return 0;
  }
  const cutoff = now.getTime() - retentionDays * 86400_000;
  let pruned = 0;
  for (const name of names) {
    // 双形兼容：现行 `...-HH-MM-SS` 与旧 `...-HHmmss`（改形前的存量包，期内认到、过期自然滚掉）
    const m = name.match(/^weave-backup-(\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}-\d{6})\.tar\.gz$/);
    if (!m) continue;
    const d = parseStamp(m[1]!);
    if (d && d.getTime() < cutoff) {
      try {
        await (await import('node:fs/promises')).rm(path.join(backupsDir, name));
        pruned++;
      } catch {
        // 删不掉下次再来
      }
    }
  }
  return pruned;
}

function parseStamp(s: string): Date | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})-(\d{2})-?(\d{2})-?(\d{2})$/);
  if (!m) return null;
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  );
}

/** market 仓的 git 管理文件清单；仓不在 git 下返回 null（文件不进包）。 */
async function gitTrackedFiles(repo: string, exec: WorktreeGitExec): Promise<string[] | null> {
  const r = await exec('git', ['ls-files', '-z'], { cwd: repo });
  if (r.code !== 0) return null;
  return r.stdout.split('\0').filter((s) => s.length > 0);
}
