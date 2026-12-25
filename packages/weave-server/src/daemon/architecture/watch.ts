import { readdirSync, statSync, watch, type Dirent, type FSWatcher, type Stats } from 'node:fs';
import path from 'node:path';
import { isSkippedArchitecturePath } from './baseline/scan-files.js';

const MAX_DIR_WATCHES = 2048;
const SCOPE_FILES = new Set(['.gitignore']);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 有界 Workspace 文件监听：Windows/macOS 用一个递归 fs.watch，Linux 按目录
 * 建 inotify watch 并设上限；exclude 与索引扫描共用 skippedPath。只做事件
 * 采集与去噪，debounce/增量构建/pending 台账归 ArchitectureAutoIndexScheduler。
 */
export class ArchitectureWorkspaceWatcher {
  private readonly watchers = new Map<string, FSWatcher>();
  private stopped = false;
  private degraded = false;
  private dirCount = 0;

  constructor(
    private readonly root: string,
    private readonly opts: {
      onFile: (rel: string) => void;
      onRescan: (reason: string) => void;
      onDegraded: (reason: string) => void;
      isRelevant: (rel: string) => boolean;
      isFileStateCurrent?: (rel: string, st: Stats) => boolean;
    },
  ) {}

  start(): boolean {
    if (this.stopped || this.degraded) return false;
    try {
      if (process.platform === 'win32' || process.platform === 'darwin') {
        const watcher = watch(this.root, { recursive: true, persistent: false }, (_event, filename) => {
          this.onRecursiveEvent(filename);
        });
        watcher.on('error', (err) => this.degrade(`watch-error:${errorText(err)}`));
        this.watchers.set(this.root, watcher);
        return true;
      }
      this.watchDirectories();
      return this.watchers.size > 0;
    } catch (err) {
      this.degrade(`watch-unavailable:${errorText(err)}`);
      return false;
    }
  }

  stop(): void {
    this.stopped = true;
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        /* best-effort */
      }
    }
    this.watchers.clear();
  }

  private degrade(reason: string): void {
    if (this.degraded || this.stopped) return;
    this.degraded = true;
    this.stop();
    this.opts.onDegraded(reason);
  }

  private watchDirectories(): void {
    const walk = (relDir: string): void => {
      if (this.stopped || this.degraded) return;
      if (relDir && isSkippedArchitecturePath(relDir)) return;
      if (this.dirCount >= MAX_DIR_WATCHES) {
        this.degrade('watch-limit-reached');
        return;
      }
      const abs = relDir ? path.join(this.root, relDir) : this.root;
      let stat;
      try {
        stat = statSync(abs);
      } catch {
        return;
      }
      if (!stat.isDirectory()) return;
      if (!this.watchers.has(abs)) {
        if (this.dirCount >= MAX_DIR_WATCHES) {
          this.degrade('watch-limit-reached');
          return;
        }
        try {
          this.dirCount += 1;
          const watcher = watch(abs, { persistent: false }, (_event, filename) => {
            this.onDirectoryEvent(relDir, filename);
          });
          watcher.on('error', (err) => {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
              this.opts.onRescan('directory-removed');
              return;
            }
            this.degrade(`watch-error:${errorText(err)}`);
          });
          this.watchers.set(abs, watcher);
        } catch (err) {
          this.degrade(`watch-unavailable:${errorText(err)}`);
          return;
        }
      }
      let entries: Dirent[];
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        walk(rel);
        if (this.degraded) return;
      }
    };
    walk('');
  }

  private onRecursiveEvent(filename: string | Buffer | null): void {
    if (this.stopped || this.degraded) return;
    if (filename === null) {
      this.opts.onRescan('unknown-path');
      return;
    }
    const rel = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename;
    this.handlePath(rel);
  }

  private onDirectoryEvent(relDir: string, filename: string | Buffer | null): void {
    if (this.stopped || this.degraded) return;
    if (filename === null) {
      this.opts.onRescan('unknown-path');
      return;
    }
    const name = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename;
    const rel = relDir ? `${relDir}/${name}` : name;
    this.handlePath(rel);
  }

  private handlePath(rawRel: string): void {
    const rel = rawRel.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!rel) {
      this.opts.onRescan('empty-path');
      return;
    }
    if (isSkippedArchitecturePath(rel)) return;
    if (SCOPE_FILES.has(path.posix.basename(rel))) {
      this.opts.onRescan('scope-changed');
      return;
    }
    const abs = path.resolve(this.root, rel);
    let st: Stats;
    try {
      st = statSync(abs);
    } catch {
      if (this.opts.isRelevant(rel)) this.opts.onFile(rel);
      else this.opts.onRescan('path-removed');
      return;
    }
    if (st.isDirectory()) {
      if (process.platform !== 'win32' && process.platform !== 'darwin') {
        const before = this.watchers.size;
        this.watchDirectories();
        if (this.watchers.size !== before) this.opts.onRescan('directory-changed');
      }
      return;
    }
    if (!st.isFile() || !this.opts.isRelevant(rel)) return;
    try {
      if (this.opts.isFileStateCurrent?.(rel, st)) return;
    } catch {
      /* guard is an optimization */
    }
    this.opts.onFile(rel);
  }
}
