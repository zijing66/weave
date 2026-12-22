import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync, utimesSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  hashSkillDir,
  maxMtimeDir,
  hashMcpConfig,
  FingerprintCache,
  type TreeScanStats,
} from '../fingerprint.js';
import type { McpServerConfig } from '../installer.js';

describe('hashSkillDir', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'weave-fp-'));
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '# skill');
    writeFileSync(join(dir, 'scripts', 'run.py'), 'print(1)');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('is stable across calls for unchanged content', async () => {
    const a = await hashSkillDir(dir);
    const b = await hashSkillDir(dir);
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
  });

  it('changes when content changes', async () => {
    const before = await hashSkillDir(dir);
    writeFileSync(join(dir, 'SKILL.md'), '# skill v2');
    const after = await hashSkillDir(dir);
    expect(after).not.toBe(before);
  });

  it('is order-independent (file add order does not matter)', async () => {
    const d1 = mkdtempSync(join(tmpdir(), 'weave-fp1-'));
    const d2 = mkdtempSync(join(tmpdir(), 'weave-fp2-'));
    try {
      // same files, written in different order
      writeFileSync(join(d1, 'a.md'), 'A');
      writeFileSync(join(d1, 'b.md'), 'B');
      writeFileSync(join(d2, 'b.md'), 'B');
      writeFileSync(join(d2, 'a.md'), 'A');
      expect(await hashSkillDir(d1)).toBe(await hashSkillDir(d2));
    } finally {
      rmSync(d1, { recursive: true, force: true });
      rmSync(d2, { recursive: true, force: true });
    }
  });

  it('ignores .weave sidecar directories', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-fp-sc-'));
    try {
      writeFileSync(join(d, 'SKILL.md'), '# x');
      const base = await hashSkillDir(d);
      mkdirSync(join(d, '.weave'), { recursive: true });
      writeFileSync(join(d, '.weave', 'statusline.json'), '{}');
      expect(await hashSkillDir(d)).toBe(base);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('maxMtimeDir', () => {
  it('returns 0 for missing dir', async () => {
    expect(await maxMtimeDir(join(tmpdir(), 'weave-nope-xyz'))).toBe(0);
  });

  it('reflects the newest file mtime', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-mt-'));
    try {
      writeFileSync(join(d, 'a.md'), 'a');
      const future = new Date(Date.now() + 100000);
      utimesSync(join(d, 'a.md'), future, future);
      const m = await maxMtimeDir(d);
      expect(m).toBeGreaterThan(0);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('hashMcpConfig', () => {
  it('is stable regardless of key insertion order', () => {
    const a: McpServerConfig = { command: 'npx', args: ['x'], env: { B: '2', A: '1' } };
    const b: McpServerConfig = { env: { A: '1', B: '2' }, args: ['x'], command: 'npx' };
    expect(hashMcpConfig(a)).toBe(hashMcpConfig(b));
  });

  it('changes when a value changes', () => {
    const a: McpServerConfig = { command: 'npx' };
    const b: McpServerConfig = { command: 'node' };
    expect(hashMcpConfig(a)).not.toBe(hashMcpConfig(b));
  });
});

describe('FingerprintCache', () => {
  it('reuses hash while mtime unchanged, recomputes after change', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-fpc-'));
    try {
      writeFileSync(join(d, 'SKILL.md'), '# v1');
      const cache = new FingerprintCache();
      const h1 = await cache.get(d);

      // unchanged → same cached hash
      const h2 = await cache.get(d);
      expect(h2).toBe(h1);

      // mutate content + bump mtime → new hash
      writeFileSync(join(d, 'SKILL.md'), '# v2');
      const h3 = await cache.get(d);
      expect(h3).not.toBe(h1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('invalidate forces recompute', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-fpc2-'));
    try {
      writeFileSync(join(d, 'SKILL.md'), '# v1');
      const cache = new FingerprintCache();
      await cache.get(d);
      cache.invalidate(d);
      // after invalidate, get recomputes (still same content → same hash)
      expect(await cache.get(d)).toBe(await hashSkillDir(d));
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('incremental scan reuses unchanged file hashes and rehashes only the changed file', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-fpi-'));
    const scans: TreeScanStats[] = [];
    const cache = new FingerprintCache({ onScan: (_r, s) => scans.push(s) });
    try {
      writeFileSync(join(d, 'a.md'), 'A v1');
      writeFileSync(join(d, 'b.md'), 'B v1');
      const h1 = await cache.get(d);
      expect(scans[0]).toMatchObject({ files: 2, hashed: 2, reused: 0 });

      writeFileSync(join(d, 'a.md'), 'A v2 changed');
      const h2 = await cache.get(d);
      expect(h2).not.toBe(h1);
      expect(scans[1]).toMatchObject({ files: 2, hashed: 1, reused: 1 });
    } finally {
      await cache.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('persists the manifest across cache instances and reuses all unchanged hashes', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpp-'));
    const d = join(base, 'skill');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'SKILL.md'), '# persisted');
    const storePath = join(base, 'index.sqlite');
    try {
      const scans1: TreeScanStats[] = [];
      const cache1 = new FingerprintCache({ storePath, onScan: (_r, s) => scans1.push(s) });
      const h1 = await cache1.get(d);
      expect(scans1[0]).toMatchObject({ hashed: 1, reused: 0 });
      await cache1.close();

      const scans2: TreeScanStats[] = [];
      const cache2 = new FingerprintCache({ storePath, onScan: (_r, s) => scans2.push(s) });
      const h2 = await cache2.get(d);
      await cache2.close();
      expect(h2).toBe(h1);
      expect(scans2[0]).toMatchObject({ files: 1, hashed: 0, reused: 1 });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent get calls for the same directory', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-fpsf-'));
    let scans = 0;
    const cache = new FingerprintCache({ onScan: () => scans++ });
    try {
      writeFileSync(join(d, 'SKILL.md'), '# one');
      const hashes = await Promise.all([cache.get(d), cache.get(d), cache.get(d)]);
      expect(new Set(hashes).size).toBe(1);
      expect(scans).toBe(1);
    } finally {
      await cache.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('canonicalizes symlinks/junctions so the same real directory reuses one entry', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpl-'));
    const real = join(base, 'real');
    const link = join(base, 'link');
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'SKILL.md'), '# linked');
    try {
      symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      rmSync(base, { recursive: true, force: true });
      return;
    }
    let scans = 0;
    const cache = new FingerprintCache({ freshMs: 10_000, onScan: () => scans++ });
    try {
      const h1 = await cache.get(real);
      const h2 = await cache.get(link);
      expect(h2).toBe(h1);
      expect(scans).toBe(1);
    } finally {
      await cache.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('invalidatePath drops the fresh window when a watched file changes', async () => {
    const d = mkdtempSync(join(tmpdir(), 'weave-fpv-'));
    const cache = new FingerprintCache({ freshMs: 60_000 });
    try {
      const file = join(d, 'SKILL.md');
      writeFileSync(file, '# v1');
      const h1 = await cache.get(d);
      writeFileSync(file, '# v2 changed');
      cache.invalidatePath(file);
      const h2 = await cache.get(d);
      expect(h2).not.toBe(h1);
    } finally {
      await cache.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('runs scans in the dedicated worker and matches the in-process digest', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpw-'));
    const d = join(base, 'skill');
    mkdirSync(join(d, 'scripts'), { recursive: true });
    writeFileSync(join(d, 'SKILL.md'), '# worker');
    writeFileSync(join(d, 'scripts', 'run.py'), 'print(1)');
    const cache = new FingerprintCache({ worker: true, storePath: join(base, 'index.sqlite') });
    try {
      const h = await cache.get(d);
      expect(h).toBe(await hashSkillDir(d));
    } finally {
      await cache.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('project roots are persisted under <project>/.weave/cache, global roots keep the global store', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpq-'));
    const project = join(base, 'project');
    const skill = join(project, '.claude', 'skills', 'demo');
    const globalSkill = join(base, 'global-skill');
    mkdirSync(skill, { recursive: true });
    mkdirSync(join(project, '.weave'), { recursive: true });
    mkdirSync(globalSkill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '# project');
    writeFileSync(join(globalSkill, 'SKILL.md'), '# global');
    const storePath = join(base, 'global', 'fingerprint-index.sqlite');
    const cache = new FingerprintCache({ storePath });
    try {
      await cache.get(skill, { projectRoot: project });
      await cache.get(globalSkill);
      expect(existsSync(join(project, '.weave', 'cache', 'fingerprint-index.sqlite'))).toBe(true);
      expect(existsSync(storePath)).toBe(true);
    } finally {
      await cache.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('project roots without .weave fall back to an isolated global cache file', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpf-'));
    const project = join(base, 'project');
    const skill = join(project, '.claude', 'skills', 'demo');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '# fallback');
    const storePath = join(base, 'global', 'fingerprint-index.sqlite');
    const cache = new FingerprintCache({ storePath });
    try {
      await cache.get(skill, { projectRoot: project });
      const files = readdirSync(join(base, 'global', 'fingerprint-projects'));
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/\.sqlite$/);
      expect(existsSync(join(project, '.weave'))).toBe(false);
    } finally {
      await cache.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('worker mode routes project stores independently from the global store', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpwq-'));
    const project = join(base, 'project');
    const skill = join(project, '.claude', 'skills', 'demo');
    mkdirSync(skill, { recursive: true });
    mkdirSync(join(project, '.weave'), { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '# worker project');
    const cache = new FingerprintCache({ worker: true, storePath: join(base, 'global.sqlite') });
    try {
      expect(await cache.get(skill, { projectRoot: project })).toBe(await hashSkillDir(skill));
      expect(existsSync(join(project, '.weave', 'cache', 'fingerprint-index.sqlite'))).toBe(true);
    } finally {
      await cache.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('rebuilds a corrupt persisted store instead of failing the scan', async () => {
    const base = mkdtempSync(join(tmpdir(), 'weave-fpc3-'));
    const d = join(base, 'skill');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'SKILL.md'), '# recover');
    const storePath = join(base, 'index.sqlite');
    writeFileSync(storePath, 'not a sqlite database');
    const cache = new FingerprintCache({ storePath });
    try {
      expect(await cache.get(d)).toBe(await hashSkillDir(d));
    } finally {
      await cache.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
