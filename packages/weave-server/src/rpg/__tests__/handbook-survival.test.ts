import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupHandbook,
  exportHandbook,
  hasHandbookBackup,
  handbookBackupRoot,
  importHandbook,
  restoreHandbook,
} from '../handbook-survival.js';
import { RpgHandbookRepository } from '../handbook.js';

let root: string;
let handbookDir: string;
let backupDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'weave-hb-survival-'));
  handbookDir = join(root, 'handbook');
  backupDir = handbookBackupRoot(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function entry(name: string, description: string, body: string, createdAt?: string): string {
  const meta: Record<string, unknown> = {
    name,
    description,
    metadata: { type: 'rpg-handbook', source: 'god' },
    ...(createdAt ? { createdAt } : {}),
  };
  return `---\n${JSON.stringify(meta, null, 2)}\n---\n\n${body}\n`;
}

describe('backupHandbook（快照）', () => {
  it('全部 .md 进快照；已删条目不再留存（覆盖式）', async () => {
    mkdirSync(handbookDir, { recursive: true });
    writeFileSync(join(handbookDir, 'a.md'), entry('a', 'A', 'body-a'), 'utf-8');
    writeFileSync(join(handbookDir, 'b.md'), entry('b', 'B', 'body-b'), 'utf-8');
    await backupHandbook(handbookDir, backupDir);
    expect(await hasHandbookBackup(backupDir)).toBe(true);

    // b 被剪掉 → 再快照 → 快照里 b 消失（不残留僵尸）
    rmSync(join(handbookDir, 'b.md'));
    await backupHandbook(handbookDir, backupDir);
    expect(existsSync(join(backupDir, 'b.md'))).toBe(false);
    expect(existsSync(join(backupDir, 'a.md'))).toBe(true);
  });

  it('空库快照后 hasHandbookBackup 答 false（scaffold 不做无意义恢复）', async () => {
    mkdirSync(handbookDir, { recursive: true });
    await backupHandbook(handbookDir, backupDir);
    expect(await hasHandbookBackup(backupDir)).toBe(false);
  });
});

describe('restoreHandbook（备份 → 清空 → 恢复）', () => {
  it('模拟重装：清空后恢复，条目与索引一致', async () => {
    const repo = new RpgHandbookRepository(handbookDir);
    await repo.learn({ name: 'retry-then-flush', description: '先重试再冲', body: '套路正文' });
    await repo.learn({ name: 'check-log-first', description: '先查日志', body: '另一条' });
    await backupHandbook(handbookDir, backupDir);

    // 重装 = 手法库目录整个没了
    rmSync(handbookDir, { recursive: true, force: true });
    expect((await new RpgHandbookRepository(handbookDir).list()).entries).toEqual([]);

    const report = await restoreHandbook(handbookDir, backupDir);
    expect(report.restored).toBe(2);

    const after = await new RpgHandbookRepository(handbookDir).list();
    expect(after.entries.map((e) => e.name).sort()).toEqual(['check-log-first', 'retry-then-flush']);
    expect(after.broken).toEqual([]);
    // 索引由 learn 内部 regen——恢复路径的索引也要单行一事实
    const repoAfter = new RpgHandbookRepository(handbookDir);
    await repoAfter.learn({ name: 'retry-then-flush', description: '先重试再冲', body: '套路正文' });
    const index = readFileSync(join(handbookDir, 'MEMORY.md'), 'utf-8');
    expect(index).toContain('[retry-then-flush](retry-then-flush.md) — 先重试再冲');
  });

  it('同名巩固按新者胜：备份侧 createdAt 更新才覆盖，且保留原 createdAt', async () => {
    const repo = new RpgHandbookRepository(handbookDir);
    await repo.learn({ name: 'skill-x', description: '旧认识', body: 'v1' });
    const originalCreatedAt = (await repo.list()).entries[0]!.createdAt;
    await backupHandbook(handbookDir, backupDir);

    // 备份侧写入更新的正文（createdAt 推后）
    const newer = entry('skill-x', '新认识', 'v2-更准', new Date(Date.parse(originalCreatedAt!) + 60_000).toISOString());
    writeFileSync(join(backupDir, 'skill-x.md'), newer, 'utf-8');

    const report = await restoreHandbook(handbookDir, backupDir);
    expect(report.mergedNewer).toBe(1);
    const after = (await repo.list()).entries[0]!;
    expect(after.body).toBe('v2-更准');
    expect(after.createdAt).toBe(originalCreatedAt); // 巩固保留首记 createdAt
  });

  it('备份侧不比库新 → keptOlder 不动', async () => {
    const repo = new RpgHandbookRepository(handbookDir);
    mkdirSync(handbookDir, { recursive: true });
    const old = entry('skill-y', '旧', 'old-body', '2026-01-01T00:00:00Z');
    writeFileSync(join(handbookDir, 'skill-y.md'), old, 'utf-8');
    await backupHandbook(handbookDir, backupDir);
    // 库侧已巩固出更新版本
    await repo.learn({ name: 'skill-y', description: '旧', body: 'new-body' });

    const report = await restoreHandbook(handbookDir, backupDir);
    expect(report.keptOlder).toBe(1);
    expect((await repo.list()).entries[0]!.body).toBe('new-body');
  });

  it('坏文件原样进库（list 时如实进 broken，不伪造）', async () => {
    mkdirSync(handbookDir, { recursive: true });
    writeFileSync(join(handbookDir, 'good.md'), entry('good', 'g', 'b'), 'utf-8');
    writeFileSync(join(handbookDir, 'corrupt.md'), '不是 frontmatter 的烂文', 'utf-8');
    await backupHandbook(handbookDir, backupDir);

    rmSync(handbookDir, { recursive: true, force: true });
    await restoreHandbook(handbookDir, backupDir);

    const after = await new RpgHandbookRepository(handbookDir).list();
    expect(after.entries.map((e) => e.name)).toEqual(['good']);
    expect(after.broken).toEqual(['corrupt.md']);
  });
});

describe('exportHandbook / importHandbook（人工兜底）', () => {
  it('导出 → 清空 → 导入，条目回来', async () => {
    const repo = new RpgHandbookRepository(handbookDir);
    await repo.learn({ name: 'carry-over', description: '带走的', body: '内容' });
    const dumped = await exportHandbook(handbookDir);
    expect(dumped).toHaveLength(1);

    rmSync(handbookDir, { recursive: true, force: true });
    const report = await importHandbook(handbookDir, dumped);
    expect(report.restored).toBe(1);
    const after = await new RpgHandbookRepository(handbookDir).list();
    expect(after.entries[0]).toMatchObject({ name: 'carry-over', body: '内容' });
  });

  it('导入拒绝路径逃逸（name 带分隔符跳过）', async () => {
    mkdirSync(handbookDir, { recursive: true });
    const report = await importHandbook(handbookDir, [
      { name: '../evil.md', raw: entry('evil', 'e', 'x') },
      { name: 'ok.md', raw: entry('ok', 'o', 'y') },
    ]);
    expect(report.restored).toBe(1);
    expect(existsSync(join(handbookDir, 'ok.md'))).toBe(true);
    expect(existsSync(join(root, 'evil.md'))).toBe(false);
  });
});
