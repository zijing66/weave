import { useMemo, useState } from 'react';
import type {
  AssetEntry,
  AssetScope,
  FileAssetUpdate,
  InstallCapabilities,
} from '@/lib/api';
import { Tooltip } from '@/components/ui/tooltip';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { useT } from '@/i18n/I18nProvider';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import {
  buildTree,
  collectDirPaths,
  countTags,
  filterAssetsByTags,
  sortChipKinds,
  updateMapOf,
} from './assets/file-tree-model';
import { AssetTreeNode, KindChip, type FileAssetRow } from './assets/FileTreeRow';

export type { FileAssetRow } from './assets/FileTreeRow';

/**
 * The 资源管理 view: every project asset in one file tree (skills, MCP,
 * instructions, commands, agents, workflows, rules, hooks, plugins, mods,
 * settings …), filtered by multi-select type chips — one chip per bucket in
 * `BUCKET_ORDER`; a file matches a selection when ANY of its tags is active
 * (mods files carry both plugin and mods). Clicking a file opens the
 * right-side preview drawer; uninstallable kinds expose a hover trash.
 */
export function FileAssetTree({
  scope,
  assets,
  capabilities,
  updates,
  onUninstall,
  onOpenFile,
  home,
}: {
  /** Which view this tree is in — prefixes the heading (项目 X / 全局 X). */
  scope: AssetScope;
  assets: AssetEntry[];
  /** 用户家目录（资产路由随行）：tooltip 的 absPath 显示成 `~/…` 形；null = 原样。 */
  home: string | null;
  /** 安装属性矩阵——卸载门控数据源（§6-4）。 */
  capabilities?: InstallCapabilities | null;
  /** Update info already filtered to this mode's scope. */
  updates?: FileAssetUpdate[];
  /** 缺省 = 只读视图（不给卸载按钮）。 */
  onUninstall?: (row: FileAssetRow) => void | Promise<void>;
  onOpenFile: (relPath: string) => void;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const counts = useMemo(() => countTags(assets), [assets]);

  // Multi-select filter: an empty selection means "show everything". Only
  // kinds the taxonomy knows can stay active — anything else self-heals.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const active = useMemo(() => {
    const s = new Set<string>();
    for (const k of selected) if (counts.has(k)) s.add(k);
    return s;
  }, [selected, counts]);
  const visible = useMemo(() => filterAssetsByTags(assets, active), [assets, active]);

  const tree = useMemo(() => buildTree(visible), [visible]);
  const updateMap = useMemo(() => updateMapOf(updates), [updates]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = (path: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const allDirPaths = useMemo(() => collectDirPaths(tree), [tree]);
  const anyCollapsed = collapsed.size > 0;
  /** One button that flips between expand-all and collapse-all. */
  const toggleAll = () =>
    anyCollapsed ? setCollapsed(new Set()) : setCollapsed(new Set(allDirPaths));

  const chipKinds = useMemo(() => sortChipKinds(counts), [counts]);
  const toggleKind = (k: string) => {
    const next = new Set(active);
    if (!next.delete(k)) next.add(k);
    setSelected(next);
  };

  const scopeLabel = scope === 'user' ? t('fileTree.scopeGlobal') : t('fileTree.scopeProject');
  // 路径提示由 descriptor 派生（前端不写 harness 路径字面量）；词典只承载可译后缀。
  const dirList = catalog.descriptors
    .map((d) => (scope === 'user' ? `~/${d.dotDir}/` : `${d.dotDir}/`))
    .join(' · ');

  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-semibold text-neutral-400 uppercase">
          {scopeLabel} {t('fileTree.title')}{' '}
          <span className="text-neutral-600 normal-case font-normal">
            {scope === 'user' ? dirList : t('fileTree.pathsProject', { dirs: dirList })}
          </span>
        </h2>
        <span className="ml-auto rounded-full bg-neutral-800/60 text-neutral-400 px-1.5 py-0.5 text-10 font-medium tabular-nums">
          {active.size ? `${visible.length} / ${assets.length}` : assets.length}
        </span>
        {allDirPaths.length > 0 && (
          <Tooltip
            label={anyCollapsed ? t('fileTree.expandAllDirs') : t('fileTree.collapseAllDirs')}
          >
            <button
              type="button"
              onClick={toggleAll}
              className="inline-flex items-center gap-1 rounded-full border border-neutral-600/50 bg-neutral-800 text-neutral-400 px-1.5 py-0.5 text-10 hover:bg-neutral-700 [&_svg]:pointer-events-none"
            >
              {anyCollapsed ? (
                <ChevronsUpDown className="h-2.5 w-2.5" />
              ) : (
                <ChevronsDownUp className="h-2.5 w-2.5" />
              )}
              {anyCollapsed ? t('fileTree.expandAll') : t('fileTree.collapseAll')}
            </button>
          </Tooltip>
        )}
      </div>

      {/* Multi-select type filter — empty selection shows every kind. */}
      <div className="flex flex-wrap items-center gap-1.5">
        <KindChip active={active.size === 0} onClick={() => setSelected(new Set())}>
          {t('fileTree.all')}
          <span className="tabular-nums text-10 opacity-70">{assets.length}</span>
        </KindChip>
        {chipKinds.map((k) => (
          <KindChip key={k} kind={k} active={active.has(k)} onClick={() => toggleKind(k)}>
            {k}
            <span className="tabular-nums text-10 opacity-70">{counts.get(k) ?? 0}</span>
          </KindChip>
        ))}
      </div>

      {tree.length === 0 ? (
        <p className="text-xs text-neutral-600 border border-dashed border-edge/[0.06] rounded-md p-3">
          {t('fileTree.emptyFiltered')}
        </p>
      ) : (
        // Fixed max height: the tree scrolls inside itself instead of
        // stretching the page (chips + panel below stay reachable).
        // max-h-[45%] 不用 45vh：根 zoom 下视口单位被二次放大（见 index.css #root 注）
        <div className="max-h-[45%] overflow-y-auto rounded-lg border border-edge/[0.06] bg-neutral-900/40 p-2 space-y-0.5">
          {tree.map((node) => (
            <AssetTreeNode
              key={node.type === 'dir' ? node.path : node.asset.relPath}
              node={node}
              depth={0}
              scope={scope}
              capabilities={capabilities}
              updateMap={updateMap}
              collapsed={collapsed}
              onToggle={toggle}
              onOpenFile={onOpenFile}
              onUninstall={onUninstall}
              home={home}
            />
          ))}
        </div>
      )}
    </section>
  );
}
