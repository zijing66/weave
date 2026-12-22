import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { ArchitectureError } from './service-errors.js';

const STALE_MS = 10 * 60 * 1000;

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class ArchitectureProjectLock {
  private readonly lockPath: string;
  private held = false;

  constructor(cacheDir: string, lockName = '.lock') {
    this.lockPath = path.join(cacheDir, lockName);
  }

  acquire(): void {
    if (this.held) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath, 'wx');
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        closeSync(fd);
        this.held = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new ArchitectureError('cache-unwritable', 503, 'Architecture cache lock is not writable');
        }
        if (attempt === 0 && this.isStale()) {
          try {
            unlinkSync(this.lockPath);
            continue;
          } catch {
            /* someone else cleared it */
          }
        }
        throw new ArchitectureError('index-busy', 409, 'Index build already in progress for this project');
      }
    }
  }

  private isStale(): boolean {
    try {
      const stat = statSync(this.lockPath);
      if (Date.now() - stat.mtimeMs > STALE_MS) return true;
      const raw = readFileSync(this.lockPath, 'utf-8');
      const parsed = JSON.parse(raw) as { pid?: number };
      if (typeof parsed.pid === 'number') return !pidAlive(parsed.pid);
      return true;
    } catch {
      return !existsSync(this.lockPath);
    }
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      unlinkSync(this.lockPath);
    } catch {
      /* best-effort */
    }
  }
}
