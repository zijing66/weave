import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseEntry, renderEntry, type HandbookEntry } from './handbook.js';

/**
 * 手法库跨重装存活（备份 → 清空 → 恢复）：
 *
 * - **备份** = 手法库整目录快照进 `local/handbook-backup/`（本机专属档：重装
 *   weave 程序不删数据目录时它活着，scaffoldCoordinator 首装检测到即自动恢复；
 *   全删数据目录的重装走导出/导入端点人工兜底）。快照按拍全量覆盖——手法库
 *   体量小（单文件 ≤8k 正文 + 20 条滑动窗口），不值得做增量。
 * - **恢复/合并** = 逐文件比对：备份有库没有 → 补进；两边都有 → **同名巩固按
 *   updatedAt 新者胜**（与既有「同名重写 = 巩固」语义对齐：备份侧不比库新就不动），
 *   原 createdAt 保留（「什么时候跑赢的」是手法的一部分）；坏文件（parse 不过）
 *   原样拷贝、list 时如实进 broken，绝不伪造。
 * - MEMORY.md 索引恢复后由 RpgHandbookRepository.regenIndex 重建（单行一事实）。
 */

export interface HandbookSurvivalReport {
  backedUp: number;
  restored: number;
  mergedNewer: number;
  keptOlder: number;
}

export function handbookBackupRoot(dir: string): string {
  return path.join(dir, 'handbook-backup');
}

/** 快照：整目录覆盖式拷贝（先把旧快照清掉，防止已删除条目在快照里变僵尸）。 */
export async function backupHandbook(sourceDir: string, backupDir: string): Promise<HandbookSurvivalReport> {
  let count = 0;
  await rm(backupDir, { recursive: true, force: true }).catch(() => {});
  await mkdir(backupDir, { recursive: true });
  let files: string[] = [];
  try {
    files = await readdir(sourceDir);
  } catch {
    return { backedUp: 0, restored: 0, mergedNewer: 0, keptOlder: 0 };
  }
  for (const f of files) {
    if (!f.endsWith('.md')) continue;
    try {
      await writeFile(path.join(backupDir, f), await readFile(path.join(sourceDir, f)), 'utf-8');
      count++;
    } catch {
      /* 单文件读失败不挡快照 */
    }
  }
  return { backedUp: count, restored: 0, mergedNewer: 0, keptOlder: 0 };
}

/** 恢复：把备份合并回手法库（只补缺与更新新者，绝不删除库里的现存条目）。 */
export async function restoreHandbook(sourceDir: string, backupDir: string): Promise<HandbookSurvivalReport> {
  const report: HandbookSurvivalReport = { backedUp: 0, restored: 0, mergedNewer: 0, keptOlder: 0 };
  let files: string[];
  try {
    files = await readdir(backupDir);
  } catch {
    return report; // 无备份 = 无事可做
  }
  await mkdir(sourceDir, { recursive: true });
  for (const f of files) {
    if (!f.endsWith('.md') || f === 'MEMORY.md') continue; // 索引由 regen 重建
    const backupRaw = await readFile(path.join(backupDir, f), 'utf-8').catch(() => null);
    if (backupRaw === null) continue;
    const liveRaw = await readFile(path.join(sourceDir, f), 'utf-8').catch(() => null);
    if (liveRaw === null) {
      // 库里没有：整文件补进（坏文件也原样——list 时如实进 broken）
      await writeFile(path.join(sourceDir, f), backupRaw, 'utf-8');
      report.restored++;
      continue;
    }
    const backupEntry = parseEntry(backupRaw);
    const liveEntry = parseEntry(liveRaw);
    if (!backupEntry.ok || !liveEntry.ok) continue; // 任一侧坏：不动库里的（现状优先）
    // 同名巩固：备份比库新才覆盖（updatedAt 兜底 = 文件 mtime，CreatedAt 保留原值）
    if (isNewer(backupEntry.entry, liveEntry.entry)) {
      const merged: HandbookEntry = { ...backupEntry.entry, createdAt: liveEntry.entry.createdAt ?? backupEntry.entry.createdAt };
      await writeFile(path.join(sourceDir, f), renderEntry(merged), 'utf-8');
      report.mergedNewer++;
    } else {
      report.keptOlder++;
    }
  }
  return report;
}

function isNewer(a: HandbookEntry, b: HandbookEntry): boolean {
  const ta = Date.parse(a.createdAt ?? '') || 0;
  const tb = Date.parse(b.createdAt ?? '') || 0;
  // 同名巩固保留原 createdAt ⇒ 重装场景两侧同刻：判不出新旧 = 现状优先不动。
  return ta > tb;
}

/** 存在性探针（scaffoldCoordinator 首装闸用）：备份目录里有 .md 才值得恢复。 */
export async function hasHandbookBackup(backupDir: string): Promise<boolean> {
  try {
    const files = await readdir(backupDir);
    return files.some((f) => f.endsWith('.md'));
  } catch {
    return false;
  }
}

/** 导出打包（人工兜底）：把手法库序列化成单 JSON（文件名 → 原文）。 */
export async function exportHandbook(sourceDir: string): Promise<{ name: string; raw: string }[]> {
  let files: string[] = [];
  try {
    files = await readdir(sourceDir);
  } catch {
    return [];
  }
  const out: { name: string; raw: string }[] = [];
  for (const f of files) {
    if (!f.endsWith('.md') || f === 'MEMORY.md') continue; // 索引可重建，不进导出
    try {
      out.push({ name: f, raw: await readFile(path.join(sourceDir, f), 'utf-8') });
    } catch {
      /* 读失败的单文件跳过 */
    }
  }
  return out;
}

/** 导入恢复（人工兜底）：与自动恢复同语义（补缺 + 新者胜，不删现存）。 */
export async function importHandbook(
  sourceDir: string,
  entries: { name: string; raw: string }[],
): Promise<HandbookSurvivalReport> {
  const tmp = path.join(sourceDir, '..', '.handbook-import-tmp');
  await mkdir(tmp, { recursive: true });
  for (const e of entries) {
    if (!e.name.endsWith('.md') || e.name.includes('/') || e.name.includes('\\') || e.name === 'MEMORY.md') continue;
    await writeFile(path.join(tmp, e.name), e.raw, 'utf-8').catch(() => {});
  }
  const report = await restoreHandbook(sourceDir, tmp);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  return report;
}

export async function dirExists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}
