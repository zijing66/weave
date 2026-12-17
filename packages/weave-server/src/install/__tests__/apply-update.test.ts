import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { buildLibraryIndex } from '../library-index.js';
import { FingerprintCache } from '../fingerprint.js';
import { applyUpdate, syncAll } from '../apply-update.js';
import { LibraryRepository } from '../../repositories/libraries.js';
import { openDatabase } from '../../db/db.js';
import type { DatabaseSync } from 'node:sqlite';

// Isolate HOME so global-config writes never touch the real ~/.claude.
let fakeHome: string;
let db: DatabaseSync;
let libraries: LibraryRepository;

beforeAll(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'weave-au-home-'));
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  db = openDatabase(':memory:');
  libraries = new LibraryRepository(db);
});
afterAll(() => {
  rmSync(fakeHome, { recursive: true, force: true });
  db.close();
});

describe('applyUpdate — skill (project scope)', () => {
  let project: string;
  let libDir: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'weave-au-proj-'));
    libDir = mkdtempSync(join(tmpdir(), 'weave-au-lib-'));
    mkdirSync(join(libDir, 'foo'), { recursive: true });
    writeFileSync(join(libDir, 'foo', 'SKILL.md'), '# Foo v1');
    // install v1 into project
    mkdirSync(join(project, '.claude/skills/foo'), { recursive: true });
    cpSync(join(libDir, 'foo'), join(project, '.claude/skills/foo'), { recursive: true });
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(libDir, { recursive: true, force: true });
  });

  it('overwrites the installed skill with the current source', async () => {
    writeFileSync(join(libDir, 'foo', 'SKILL.md'), '# Foo v2');
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    const index = await buildLibraryIndex([lib]);
    await applyUpdate(project, { category: 'skill', name: 'foo', scope: 'project', harness: 'claude' }, index);
    expect(readFileSync(join(project, '.claude/skills/foo/SKILL.md'), 'utf-8')).toBe('# Foo v2');
  });

  it('throws when no library source matches', async () => {
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    const index = await buildLibraryIndex([lib]);
    await expect(
      applyUpdate(project, { category: 'skill', name: 'nope', scope: 'project', harness: 'claude' }, index),
    ).rejects.toThrow(/No library source/);
  });
});

describe('syncAll — batches all outdated', () => {
  let project: string;
  let libDir: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'weave-au-sync-'));
    libDir = mkdtempSync(join(tmpdir(), 'weave-au-synclib-'));
    // two skills
    for (const n of ['a', 'b']) {
      mkdirSync(join(libDir, n), { recursive: true });
      writeFileSync(join(libDir, n, 'SKILL.md'), `# ${n} v1`);
      mkdirSync(join(project, `.claude/skills/${n}`), { recursive: true });
      cpSync(join(libDir, n), join(project, `.claude/skills/${n}`), { recursive: true });
    }
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(libDir, { recursive: true, force: true });
  });

  it('updates only outdated skills, leaves up-to-date ones alone', async () => {
    // mutate only 'a' in the library
    writeFileSync(join(libDir, 'a', 'SKILL.md'), '# a v2');
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    const libs = [lib];
    const cache = new FingerprintCache();
    const result = await syncAll(project, libs, cache);
    expect(result.updated.map((u) => u.name)).toEqual(['a']);
    expect(readFileSync(join(project, '.claude/skills/a/SKILL.md'), 'utf-8')).toBe('# a v2');
    expect(readFileSync(join(project, '.claude/skills/b/SKILL.md'), 'utf-8')).toBe('# b v1');
  });
});

describe('syncAll — orphan sweep', () => {
  let project: string;
  let libDir: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'weave-au-orphan-'));
    libDir = mkdtempSync(join(tmpdir(), 'weave-au-orphanlib-'));
    mkdirSync(join(libDir, 'dropped'), { recursive: true });
    writeFileSync(join(libDir, 'dropped', 'SKILL.md'), '# dropped v1');
    mkdirSync(join(project, '.claude/skills/dropped'), { recursive: true });
    writeFileSync(join(project, '.claude/skills/dropped', 'SKILL.md'), '# dropped v1');
    // 手装 skill：无账本记录，清扫不许碰
    mkdirSync(join(project, '.claude/skills/handmade'), { recursive: true });
    writeFileSync(join(project, '.claude/skills/handmade', 'SKILL.md'), '# mine');
    // .weave/installed.json 由用例各自写
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(libDir, { recursive: true, force: true });
  });
  const writeLedger = (assets: unknown[]) => {
    mkdirSync(join(project, '.weave'), { recursive: true });
    writeFileSync(join(project, '.weave/installed.json'), JSON.stringify({ version: 1, assets }));
  };

  it('removes a library-installed skill whose library no longer ships it', async () => {
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    writeLedger([{ category: 'skill', name: 'dropped', agent: 'claude', libraryId: lib.id }]);
    // 库目录里删掉该 skill = 包方下线
    rmSync(join(libDir, 'dropped'), { recursive: true, force: true });
    const cache = new FingerprintCache();
    const result = await syncAll(project, [lib], cache);
    expect(result.removed).toEqual(['dropped (claude)']);
    expect(existsSync(join(project, '.claude/skills/dropped'))).toBe(false);
    expect(existsSync(join(project, '.claude/skills/handmade'))).toBe(true);
    const ledger = JSON.parse(readFileSync(join(project, '.weave/installed.json'), 'utf-8'));
    expect(ledger.assets).toEqual([]);
  });

  it('keeps the skill when the source library itself was deleted (删市场副本 ≠ 卸载)', async () => {
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    writeLedger([{ category: 'skill', name: 'dropped', agent: 'claude', libraryId: lib.id }]);
    libraries.remove(lib.id);
    const cache = new FingerprintCache();
    const result = await syncAll(project, [], cache);
    expect(result.removed).toEqual([]);
    expect(existsSync(join(project, '.claude/skills/dropped'))).toBe(true);
  });

  it('never touches skills without a library record (RPG / hand-installed)', async () => {
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    writeLedger([{ category: 'skill', name: 'dropped', agent: 'claude' }]);
    rmSync(join(libDir, 'dropped'), { recursive: true, force: true });
    const cache = new FingerprintCache();
    const result = await syncAll(project, [lib], cache);
    expect(result.removed).toEqual([]);
    expect(existsSync(join(project, '.claude/skills/dropped'))).toBe(true);
  });
});

describe('applyUpdate — skill (user scope)', () => {
  let libDir: string;
  beforeEach(() => {
    libDir = mkdtempSync(join(tmpdir(), 'weave-au-globlib-'));
    mkdirSync(join(libDir, 'gskill'), { recursive: true });
    writeFileSync(join(libDir, 'gskill', 'SKILL.md'), '# G v2');
    // pre-install v1 globally
    mkdirSync(join(fakeHome, '.claude/skills/gskill'), { recursive: true });
    writeFileSync(join(fakeHome, '.claude/skills/gskill/SKILL.md'), '# G v1');
  });
  afterEach(() => {
    rmSync(libDir, { recursive: true, force: true });
    rmSync(join(fakeHome, '.claude/skills/gskill'), { recursive: true, force: true });
  });

  it('overwrites the global skill from source', async () => {
    const lib = libraries.add({ path: libDir, kind: 'skill' });
    const index = await buildLibraryIndex([lib]);
    await applyUpdate({} as string, { category: 'skill', name: 'gskill', scope: 'user', harness: 'claude' }, index);
    expect(readFileSync(join(fakeHome, '.claude/skills/gskill/SKILL.md'), 'utf-8')).toBe('# G v2');
  });
});

describe('applyUpdate — mcp (project scope)', () => {
  let project: string;
  let libDir: string;
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'weave-au-mcp-'));
    libDir = mkdtempSync(join(tmpdir(), 'weave-au-mcplib-'));
    mkdirSync(join(libDir, 'mcp'), { recursive: true });
    writeFileSync(join(libDir, 'mcp', 'svc.json'), JSON.stringify({ command: 'npx', args: ['v2'] }));
    // project has v1
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { svc: { command: 'npx', args: ['v1'] } } }));
  });
  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(libDir, { recursive: true, force: true });
  });

  it('overwrites the mcp entry with the template value', async () => {
    const lib = libraries.add({ path: libDir, kind: 'both' });
    const index = await buildLibraryIndex([lib]);
    await applyUpdate(project, { category: 'mcp', name: 'svc', scope: 'project', harness: 'claude' }, index);
    const json = JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf-8'));
    expect(json.mcpServers.svc.args).toEqual(['v2']);
  });
});

// sanity: homedir isolation is actually in effect
describe('homedir isolation', () => {
  it('HOME points at the fake home', () => {
    expect(process.env.HOME).toBe(fakeHome);
    expect(homedir()).toBe(fakeHome);
  });
});
