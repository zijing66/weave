import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

/** 该目录是不是一个仓库的根（`.git` 目录 = 普通仓，`.git` 文件 = worktree / 子模块）。 */
export function hasGitDir(dir: string): Promise<boolean> {
  return lstat(path.join(dir, '.git')).then(
    () => true,
    () => false,
  );
}

/** 嵌套仓的实际 HEAD 短 hash（零子进程：HEAD → loose ref → packed-refs）。
 *  读不动（detached 之外的任何意外）返回 null，条目照常在、只是没徽标。 */
export async function nestedHeadOf(dir: string): Promise<string | null> {
  try {
    let gitDir = path.join(dir, '.git');
    if (!(await lstat(gitDir)).isDirectory()) {
      const line = /^gitdir:\s*(.+)$/m.exec(await readFile(gitDir, 'utf8'));
      if (!line) return null;
      gitDir = path.resolve(dir, line[1]!.trim());
    }
    const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    const sha: string | null = head.startsWith('ref: ')
      ? await (async () => {
          const ref = head.slice(5);
          try {
            return (await readFile(path.join(gitDir, ref), 'utf8')).trim();
          } catch {
            // loose ref 不在 → packed-refs 兜底
            const packed = await readFile(path.join(gitDir, 'packed-refs'), 'utf8');
            const hit = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
            return hit ? hit.slice(0, hit.indexOf(' ')) : null;
          }
        })()
      : head;
    return sha !== null && /^[0-9a-f]{40}$/i.test(sha) ? sha.slice(0, 7) : null;
  } catch {
    return null;
  }
}

/**
 * git 指纹：`.git/index` 的 mtime + 大小。**新建未跟踪文件不动它**（实测），所以它管
 * 「commit / 切分支 / checkout」这类立刻可感的变动，未跟踪的新建仍由硬窗兜。
 * `.git` 是文件（worktree / 子模块）时按里面那行 `gitdir:` 找过去。
 */
export async function gitStamp(root: string): Promise<string | null> {
  try {
    let gitDir = path.join(root, '.git');
    if (!(await lstat(gitDir)).isDirectory()) {
      const line = /^gitdir:\s*(.+)$/m.exec(await readFile(gitDir, 'utf8'));
      if (!line) return null;
      gitDir = path.resolve(root, line[1]!.trim());
    }
    const s = await stat(path.join(gitDir, 'index'));
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null; // 没 .git / 刚 init 还没 add 过任何东西
  }
}
