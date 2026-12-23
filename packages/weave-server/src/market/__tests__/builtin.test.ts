import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { builtinPacksRoot } from '@weavecode/templates';
import { openDatabase } from '../../db/db.js';
import { LibraryRepository } from '../../repositories/libraries.js';
import { marketLibraryRoots } from '../resolve.js';
import { discoverToolkitPacks } from '../../hooks/toolkit-scan.js';
import { getLibraryScan } from '../../install/scan-cache.js';
import {
  BUILTIN_MARKET_ID,
  builtinMarketDir,
  builtinPacksDir,
  builtinRulesDir,
  ensureBuiltinMarket,
  isBuiltinMarketDir,
  startBuiltinMarketWatch,
} from '../builtin.js';

// 热更新测试要把内置源指到临时目录（不碰包内真实资源），link/copy 原语要能强制
// 走 copy 分支——两个 mock 缺省都委托真实实现，既有测试零改。
const mocks = vi.hoisted(() => ({
  actualRoot: '',
  marketSource: '',
  linkOrCopyImpl: null as null | ((source: string, target: string) => Promise<'link' | 'copy'>),
}));

vi.mock('@weavecode/templates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weavecode/templates')>();
  mocks.actualRoot = actual.builtinMarketRoot();
  return {
    ...actual,
    builtinMarketRoot: () => (mocks.marketSource ? mocks.marketSource : actual.builtinMarketRoot()),
  };
});

vi.mock('@weavecode/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weavecode/harness')>();
  return {
    ...actual,
    linkOrCopy: (source: string, target: string) =>
      mocks.linkOrCopyImpl
        ? mocks.linkOrCopyImpl(source, target)
        : actual.linkOrCopy(source, target),
  };
});

/**
 * 内置仓落地：`<dataDir>/market/weave/` 是指向包内仓的链接（失败回退复制）
 * ——「公共全局位置优先链接」的落实。落点里**不得**写入任何东西（它是包内容）。
 */
describe('内置仓落地（market/builtin）', () => {
  let db: DatabaseSync;
  let libraries: LibraryRepository;
  let dataDir: string;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    dataDir = await mkdtemp(path.join(tmpdir(), 'weave-builtin-'));
    libraries = new LibraryRepository(db, dataDir);
  });

  afterEach(async () => {
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('落地 + 登记 libraries 行（路径相对 posix），仓内容可读', async () => {
    const r = await ensureBuiltinMarket({ libraries });
    expect(r.error).toBeUndefined();
    expect(r.changed).toBe(true);
    expect(r.form === 'link' || r.form === 'copy').toBe(true);

    const dir = builtinMarketDir(dataDir);
    const row = libraries.list().find((x) => isBuiltinMarketDir(x.path, dataDir));
    expect(row).toBeDefined();
    expect(row!.kind).toBe('both');
    expect(libraries.getByPath(dir)?.id).toBe(row!.id); // 相对/绝对两种写法同判
    // 清单与三个区都在（点在 .claude-plugin）
    expect((await readdir(dir)).sort()).toEqual(['.claude-plugin', 'init', 'plugins', 'rules']);
    expect(await readdir(builtinRulesDir(dataDir))).toHaveLength(3);
  });

  it('内置工具包仍从落地仓发现，scope 不变', async () => {
    await ensureBuiltinMarket({ libraries });
    const packs = await discoverToolkitPacks({
      root: builtinPacksDir(dataDir),
      provenance: 'builtin',
    });
    expect(packs.map((p) => p.id).sort()).toEqual([
      'diagnose-before-fix',
      'done-means-verified',
      'escalate-on-ambiguity',
      'extract-commonality',
      'file-guard',
      'horizon-bridge',
      'md-lint',
      'mission-control',
      'plan-then-execute',
      'residue-sweep',
      'scope-discipline',
      'state-accuracy',
      'weave-architecture',
      'weave-launch',
      'weave-notify',
      'weave-orchestration',
      'weave-pet-hatcher',
      'weave-plugin-creator',
      'weave-process-inject',
      'weave-relay',
      'weave-user-guide',
    ]);
    expect([...new Set(packs.map((p) => p.scope))].sort()).toEqual([
      'core-skills',
      'doc-hooks',
      'session-mods',
    ]);
  });

  it('幂等：落点已指向当前源则不动盘（changed=false、form=link）', async () => {
    const first = await ensureBuiltinMarket({ libraries });
    const again = await ensureBuiltinMarket({ libraries });
    expect(again.changed).toBe(false);
    if (first.form === 'link') {
      expect(again.form).toBe('link');
      expect((await lstat(builtinMarketDir(dataDir))).isSymbolicLink()).toBe(true);
    }
    // 重复登记不产生第二行
    expect(libraries.list().filter((x) => isBuiltinMarketDir(x.path, dataDir))).toHaveLength(1);
  });

  it('源未变时重复落地不作废扫描缓存', async () => {
    await ensureBuiltinMarket({ libraries });
    await getLibraryScan(builtinMarketDir(dataDir));
    const cache = path.join(
      path.dirname(builtinMarketDir(dataDir)),
      '.weave-scans',
      'weave',
      'scans.json',
    );
    expect(existsSync(cache)).toBe(true);
    await ensureBuiltinMarket({ libraries });
    expect(existsSync(cache)).toBe(true);
  });

  it('落点是陈旧副本/普通目录 → 重铺并改回链接（不删穿源）', async () => {
    await ensureBuiltinMarket({ libraries });
    // 模拟「当时无法建链接、回退成复制」的落点
    await rm(builtinMarketDir(dataDir), { recursive: true, force: true });
    await mkdir(builtinPacksDir(dataDir), { recursive: true });
    await writeFile(path.join(builtinMarketDir(dataDir), 'stale.txt'), 'stale\n');

    const again = await ensureBuiltinMarket({ libraries });
    expect(again.changed).toBe(true);
    expect(await readdir(builtinMarketDir(dataDir)).then((e) => e.includes('stale.txt'))).toBe(false);
    expect(await readdir(builtinPacksDir(dataDir))).toContain('core-skills');
    // 包内源目录毫发无损：重铺走 removeInstalled 的 lstat 判定（链接 unlink、
    // 副本 rm），绝不解引用连源一起删。
    expect(await readdir(builtinPacksRoot())).toEqual(
      expect.arrayContaining(['core-skills', 'doc-hooks', 'session-mods']),
    );
  });

  it('marketLibraryRoots 排除内置仓，但照常收其它市场根', async () => {
    await ensureBuiltinMarket({ libraries });
    const other = path.join(dataDir, 'market', 'claude-code-playground');
    await mkdir(other, { recursive: true });
    libraries.add({ path: other, kind: 'both' });

    const roots = marketLibraryRoots(libraries, dataDir);
    expect(roots).not.toContain(builtinMarketDir(dataDir));
    expect(roots).toContain(other);
  });

  it('id 常量与 harness 的注册键缺省市场同名（两边同名才对得上键）', () => {
    expect(BUILTIN_MARKET_ID).toBe('weave');
  });
});

/** 热更新：源临时目录 + mock 源根，验证增删改经防抖同步后扫描缓存出真结果。 */
describe('内置仓运行期热更新（startBuiltinMarketWatch）', () => {
  let db: DatabaseSync;
  let libraries: LibraryRepository;
  let dataDir: string;
  let sourceDir: string;

  const skillMd = (name: string, description: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

  /** 轮询等防抖 + 同步链落地（chokidar 事件到达 + 500ms debounce 有抖动）。 */
  async function until(cond: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('until: condition not met');
  }

  beforeEach(async () => {
    db = openDatabase(':memory:');
    dataDir = await mkdtemp(path.join(tmpdir(), 'weave-bwatch-'));
    sourceDir = await mkdtemp(path.join(tmpdir(), 'weave-bsrc-'));
    await cp(mocks.actualRoot, sourceDir, { recursive: true });
    mocks.marketSource = sourceDir;
    libraries = new LibraryRepository(db, dataDir);
  });

  afterEach(async () => {
    mocks.marketSource = '';
    mocks.linkOrCopyImpl = null;
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(sourceDir, { recursive: true, force: true });
  });

  it('链接模式：改 SKILL.md 的 description → 缓存作废重扫出新描述', async () => {
    await ensureBuiltinMarket({ libraries });
    // 探针 skill 放市场根（包子树内的 skill 隶属包、不进顶层 skills 扫描）
    const skillDir = path.join(builtinMarketDir(dataDir), 'hot-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), skillMd('hot-skill', 'description-v1'), 'utf8');
    // 预热缓存（内存 + 旁挂 scans.json 都有旧账）
    const before = await getLibraryScan(builtinMarketDir(dataDir));
    expect(before.skills.find((s) => s.name === 'hot-skill')?.description).toBe('description-v1');

    let changes = 0;
    const { close } = await startBuiltinMarketWatch({ libraries, onChange: () => { changes += 1; } });

    await writeFile(path.join(skillDir, 'SKILL.md'), skillMd('hot-skill', 'description-v2'), 'utf8');
    await until(() => changes > 0);

    const after = await getLibraryScan(builtinMarketDir(dataDir));
    expect(after.skills.find((s) => s.name === 'hot-skill')?.description).toBe('description-v2');
    expect(changes).toBe(1);
    await close();
  });

  it('新增 skill 目录与删除 skill 都出真结果（changed=false 的链接也作废缓存）', async () => {
    await ensureBuiltinMarket({ libraries });
    await getLibraryScan(builtinMarketDir(dataDir)); // 预热

    const { close } = await startBuiltinMarketWatch({ libraries, onChange: () => {} });
    const newSkill = path.join(builtinMarketDir(dataDir), 'hot-new-skill', 'SKILL.md');
    await mkdir(path.dirname(newSkill), { recursive: true });
    await writeFile(newSkill, skillMd('hot-new-skill', 'brand-new'));
    await until(async () =>
      (await getLibraryScan(builtinMarketDir(dataDir))).skills.some((s) => s.name === 'hot-new-skill'),
    );

    await rm(path.dirname(newSkill), { recursive: true, force: true });
    await until(async () =>
      !(await getLibraryScan(builtinMarketDir(dataDir))).skills.some((s) => s.name === 'hot-new-skill'),
    );
    await close();
  });

  it('copy 回退模式：改源后全量重铺，落点内容更新', async () => {
    mocks.linkOrCopyImpl = async (source, target) => {
      await rm(target, { recursive: true, force: true });
      await cp(source, target, { recursive: true });
      return 'copy';
    };
    await ensureBuiltinMarket({ libraries });
    expect((await lstat(builtinMarketDir(dataDir))).isSymbolicLink()).toBe(false);
    await getLibraryScan(builtinMarketDir(dataDir));

    const { close } = await startBuiltinMarketWatch({ libraries, onChange: () => {} });
    const srcSkill = path.join(sourceDir, 'hot-copy-skill', 'SKILL.md');
    await mkdir(path.dirname(srcSkill), { recursive: true });
    await writeFile(srcSkill, skillMd('hot-copy-skill', 'copied-over'));
    await until(async () =>
      (await getLibraryScan(builtinMarketDir(dataDir))).skills.some((s) => s.name === 'hot-copy-skill'),
    );

    const copied = await readFile(
      path.join(builtinMarketDir(dataDir), 'hot-copy-skill', 'SKILL.md'),
      'utf8',
    );
    expect(copied).toContain('copied-over');
    await close();
  });

  it('close 后不再响应变更；错误走 onError 不抛', async () => {
    await ensureBuiltinMarket({ libraries });
    await getLibraryScan(builtinMarketDir(dataDir));

    const errors: unknown[] = [];
    const { close } = await startBuiltinMarketWatch({
      libraries,
      onChange: () => {
        throw new Error('boom');
      },
      onError: (e) => errors.push(e),
    });
    const target = path.join(builtinMarketDir(dataDir), 'plugins', 'core-skills', 'err-probe.txt');
    await writeFile(target, 'x\n');
    await until(() => errors.length > 0);
    expect(errors[0]).toBeInstanceOf(Error);

    await close();
    const changesBefore = errors.length;
    await writeFile(target, 'y\n');
    await new Promise((r) => setTimeout(r, 900));
    expect(errors.length).toBe(changesBefore);
  });
});
