import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';

/**
 * 内置仓落地的装配守卫（结构断言，不是行为测试）。
 *
 * 教训来自本项目已踩过的坑：`dev-entry.ts` 曾**漏装配整条 hook 管道**，因为
 * 装配写在两个入口里各写一遍。内置仓落地同理 —— 两个入口都必须、且必须在
 * 装载插件之前调用；顺序错了 `loadAllPlugins` 会去读一个还不存在的扫描根，
 * 表现是「内置包全部消失」却不报错。
 */

const ENTRIES = ['start.ts', 'dev-entry.ts'] as const;
const BOOT = 'boot.ts';
const BOOT_MODULES = [
  'boot.ts',
  'boot-background.ts',
  'boot-engines.ts',
  'boot-refreshers.ts',
  'boot-shutdown.ts',
  'boot-server-deps.ts',
] as const;

async function sourceOf(file: string): Promise<string> {
  return readFile(new URL(`../${file}`, import.meta.url), 'utf8');
}

async function bootAssemblySource(): Promise<string> {
  return (await Promise.all(BOOT_MODULES.map(sourceOf))).join('\n');
}

describe('内置仓落地的装配守卫', () => {
  it('两个入口都经 bootDaemon，公共装配里 runStartupLifecycle 排在 loadAllPlugins 之前', async () => {
    for (const entry of ENTRIES) {
      expect(await sourceOf(entry), `${entry} 必须委托 bootDaemon`).toContain('bootDaemon(');
    }
    const src = await bootAssemblySource();
    const lifecycleAt = src.indexOf('runStartupLifecycle(');
    const loadAt = src.indexOf('loadAllPlugins(');
    expect(lifecycleAt, `${BOOT} 必须调用 runStartupLifecycle`).toBeGreaterThan(-1);
    expect(loadAt, `${BOOT} 应调用 loadAllPlugins`).toBeGreaterThan(-1);
    expect(lifecycleAt, `${BOOT} 中启动生命周期必须先于装载`).toBeLessThan(loadAt);
    expect(src, `${BOOT} 不再自调 ensureBuiltinMarket`).not.toContain('ensureBuiltinMarket(');
  });

  it('启动生命周期单点内先落地内置仓再跑升级任务', async () => {
    const src = await sourceOf('startup-lifecycle.ts');
    const ensureAt = src.indexOf('ensureBuiltinMarket(');
    const upgradeAt = src.indexOf('await runUpgradeTasks(');
    expect(ensureAt).toBeGreaterThan(-1);
    expect(upgradeAt).toBeGreaterThan(ensureAt);
  });

  it('升级后启动项收口在 startup-lifecycle：入口不再自调脚手架与 hash 回填', async () => {
    for (const entry of [...ENTRIES, BOOT]) {
      const src = await sourceOf(entry);
      expect(src, entry).not.toContain('scaffoldCoordinator(');
      expect(src, entry).not.toContain('backfillPromptHash(');
    }
    const src = await sourceOf('startup-lifecycle.ts');
    expect(src).toContain('scaffoldCoordinator(');
    expect(src).toContain('backfillPromptHash(');
  });

  it('入口不自拼落地逻辑：链接原语只出现在 market/builtin.ts', async () => {
    for (const entry of [...ENTRIES, BOOT]) {
      const src = await sourceOf(entry);
      expect(src).not.toContain('linkOrCopy(');
      expect(src).not.toContain('removeInstalled(');
    }
    const builtin = await sourceOf('../market/builtin.ts');
    expect(builtin).toContain('linkOrCopy(');
    expect(builtin).toContain('removeInstalled(');
  });

  it('公共装配装配内置仓热更新与回收，变化后通知市场和工具箱', async () => {
    const src = await bootAssemblySource();
    expect(src, BOOT).toContain('startBuiltinMarketWatch({');
    expect(src, BOOT).toContain("dataBus.emit({ key: 'market' })");
    expect(src, BOOT).toContain("dataBus.emit({ key: 'libraries' })");
    expect(src, BOOT).toContain("dataBus.emit({ key: 'toolkit' })");
    expect(src, BOOT).toContain('builtinMarketWatch.then((watcher) => watcher?.close())');
  });

  it('公共装配都有 launch 角标周期、事件更新、首帧快照和停止装配', async () => {
    const src = await bootAssemblySource();
    expect(src, BOOT).toContain("key: 'launchLive'");
    expect(src, BOOT).toContain('launchLiveRefresher.start()');
    expect(src, BOOT).toContain('launchLiveRefresher.tick()');
    expect(src, BOOT).toContain('launchLiveRefresher.stop()');
    expect(src, BOOT).toMatch(/updatesRefresher,\s+launchLiveSnapshotOf,/);
  });

  it('落点 id 与 harness 的缺省市场同名，不另抄字符串', async () => {
    const builtin = await sourceOf('../market/builtin.ts');
    expect(builtin).toContain('WEAVE_MARKETPLACE');
    expect(builtin).not.toMatch(/BUILTIN_MARKET_ID\s*=\s*'weave'/);
  });
});
