import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';

export interface ProviderDevWatcherOptions {
  onReload: () => void;
  debounceMs?: number;
}

export class ProviderDevWatcher {
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | null = null;
  private key = '[]';
  private readonly debounceMs: number;

  constructor(private readonly opts: ProviderDevWatcherOptions) {
    this.debounceMs = opts.debounceMs ?? 350;
  }

  setExtraPaths(extraPaths: readonly string[]): void {
    const key = JSON.stringify([...extraPaths].sort());
    if (key === this.key) return;
    this.key = key;
    this.closeWatchers();
    for (const raw of extraPaths) {
      if (!path.isAbsolute(raw)) continue;
      const pkgPath = path.join(raw, 'package.json');
      if (!existsSync(pkgPath)) continue;
      let entryPath: string | null = null;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
          weave?: { provider?: { entry?: unknown; transport?: unknown } };
        };
        const provider = pkg.weave?.provider;
        if (provider?.transport === 'lsp') {
          this.watchDirectory(raw, false, (name) => name === 'package.json');
          continue;
        }
        const entry = provider?.entry;
        if (typeof entry === 'string' && entry.startsWith('./') && /\.(?:js|mjs|cjs)$/.test(entry)) {
          entryPath = path.resolve(raw, entry);
        }
      } catch {
        continue;
      }
      if (!entryPath) continue;
      const entryDir = path.dirname(entryPath);
      this.watchDirectory(entryDir, true, (name) => /\.(?:js|mjs|cjs|json)$/.test(name) && !name.endsWith('.d.ts'));
      if (path.resolve(entryDir) !== path.resolve(raw)) {
        this.watchDirectory(raw, false, (name) => name === 'package.json');
      }
    }
  }

  private watchDirectory(dir: string, recursive: boolean, accept: (name: string) => boolean): void {
    try {
      const watcher = watch(dir, { recursive, persistent: false }, (_event, filename) => {
        if (filename) {
          const name = String(filename);
          if (name.includes('node_modules') || !accept(name)) return;
        }
        this.schedule();
      });
      watcher.on('error', () => undefined);
      this.watchers.push(watcher);
    } catch {
      /* best-effort dev watcher */
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.opts.onReload();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private closeWatchers(): void {
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
    }
    this.watchers = [];
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.closeWatchers();
    this.key = '[]';
  }
}
