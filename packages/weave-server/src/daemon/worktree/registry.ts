import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SessionWorktreeEntry } from './types.js';

// ---- 登记表（cache 档：只解 daemon 重启；形状对不上整表视同没有，靠孤儿清扫兜） ----

const WORKTREES_FILE = 'session-worktrees.json';

/** 读登记表：缺失 / 坏文件 / 条目缺关键字段一律视同没有（不猜）。 */
export function readWorktreeRegistry(hooksDir: string): Record<string, SessionWorktreeEntry> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(hooksDir, WORKTREES_FILE), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const out: Record<string, SessionWorktreeEntry> = {};
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (typeof value !== 'object' || value === null) continue;
      const e = value as Partial<SessionWorktreeEntry>;
      if (
        typeof e.projectId !== 'number' ||
        typeof e.path !== 'string' ||
        typeof e.branch !== 'string' ||
        typeof e.at !== 'string'
      ) {
        continue;
      }
      out[sessionId] = {
        sessionId,
        projectId: e.projectId,
        path: e.path,
        branch: e.branch,
        status: e.status ?? 'active',
        ...(typeof e.message === 'string' ? { message: e.message } : {}),
        at: e.at,
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** 原子写登记表（0600，同 pane-envs 口径）；失败静默——登记是提示面，不该拖垮请求。 */
export function writeWorktreeRegistry(
  hooksDir: string,
  entries: Record<string, SessionWorktreeEntry>,
): void {
  const file = path.join(hooksDir, WORKTREES_FILE);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(entries)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  } catch {
    // 落盘失败绝不能冒泡（内存态照常工作，重启后由孤儿清扫重建）
  }
}

export function upsertWorktreeEntry(
  hooksDir: string,
  entry: SessionWorktreeEntry,
): void {
  const entries: Record<string, SessionWorktreeEntry> = readWorktreeRegistry(hooksDir);
  entries[entry.sessionId] = entry;
  writeWorktreeRegistry(hooksDir, entries);
}

export function removeWorktreeEntry(hooksDir: string, sessionId: string): void {
  const entries = readWorktreeRegistry(hooksDir);
  if (!(sessionId in entries)) return;
  delete entries[sessionId];
  writeWorktreeRegistry(hooksDir, entries);
}
