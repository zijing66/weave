import path from 'node:path';
import { builtinRulesDir } from '../market/builtin.js';
import { getDataRoot, getPluginsDir } from '../db/paths.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import { marketLibraryRoots } from '../market/resolve.js';
import { discoverToolkitSources } from './toolkit-scan.js';
import type { LoadedPluginInfo } from './plugin-types.js';
import type { BootScope } from '../daemon/boot-tree.js';

/** 根登记只需要 loader 的两个扫描入口（测试可注入替身）。 */
export interface PluginRootLoader {
  loadRoot(root: string, scope: 'builtin' | 'user' | 'project', projectId: number | null): Promise<LoadedPluginInfo[]>;
  loadToolkitRoot(root: string, scope: 'builtin' | 'user' | 'project', projectId: number | null): Promise<LoadedPluginInfo[]>;
}

/**
 * 登记并扫描全部插件根：工具包扫描根（内置仓 `plugins/` + M3 managed 市场资源根，批 10/
 * 装载桥）→ 内置规则包根（内置仓 `rules/`）→ 全局 `<configDir>/weave/plugins/`
 * → 各注册项目 `<project>/.weave/plugins/`。放在约定位置即被识别（用户决策的接入形态）。
 * 工具包根先注册：浅层根扫描据此跳过已登记的深度根（不生成幽灵包位）。
 * 任一根目录失败不抛（loadRoot 内部已吞 readdir 错误）。
 * 启动装载与运行期「重新扫描」共用这一份派生——分两处必然漂移。
 */
export async function registerPluginRoots(
  loader: PluginRootLoader,
  deps: { libraries?: Pick<LibraryRepository, 'list'> },
  projects: ReadonlyArray<{ id: number; path: string }>,
  tree?: BootScope,
): Promise<LoadedPluginInfo[]> {
  const loaded: LoadedPluginInfo[] = [];
  const timed = async <T>(name: string, label: string, fn: () => Promise<T>): Promise<T> =>
    tree ? tree.node(name, label, fn) : fn();

  // 批 10：工具包深度根（内置 + 市场）——weave 成分走本加载器，天然停用待开关。
  const toolkitSources = discoverToolkitSources();
  if (deps.libraries) {
    for (const root of marketLibraryRoots(deps.libraries)) {
      toolkitSources.push({ root, provenance: 'market' });
    }
  }
  const seenRoots = new Set<string>(); // 幂等：同根只装一次
  await timed('plugin-toolkit-roots', '工具包扫描根', async () => {
    for (const source of toolkitSources) {
      const key = path.resolve(source.root);
      if (seenRoots.has(key)) continue;
      seenRoots.add(key);
      loaded.push(
        ...(await loader.loadToolkitRoot(
          source.root,
          source.provenance === 'builtin' ? 'builtin' : 'user',
          null,
        )),
      );
    }
  });

  // 内置规则包随 `@weavecode/templates` 的仓发货，启动时落地到数据目录
  // （见 market/builtin.ts 的 ensureBuiltinMarket）。
  loaded.push(
    ...(await timed('plugin-builtin-rules', '内置规则包', () =>
      loader.loadRoot(builtinRulesDir(getDataRoot()), 'builtin', null),
    )),
  );
  loaded.push(
    ...(await timed('plugin-global-plugins', '全局插件', () =>
      loader.loadRoot(getPluginsDir(), 'user', null),
    )),
  );
  await timed('plugin-project-roots', '项目插件根', async () => {
    for (const project of projects) {
      loaded.push(
        ...(await loader.loadRoot(
          path.join(project.path, '.weave', 'plugins'),
          'project',
          project.id,
        )),
      );
    }
  });
  return loaded;
}
