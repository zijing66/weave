import { useEffect, useMemo, useRef, useState } from 'react';
import type { Harness } from '@weavecode/core/harness';
import type { AssetScope, ToolkitPack } from '@/lib/api';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { useT } from '@/i18n/I18nProvider';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderTree,
  Package,
  TriangleAlert,
} from 'lucide-react';
import { toggleIn } from '@/lib/repo-groups';
import { StatusPill, statusTone } from '@/components/ui/status-pill';
import { useToolkit } from './assets/use-toolkit';
import { ToolkitPackRow } from './assets/ToolkitPackRow';
import {
  SCOPE_ROOT_KEY,
  isFlatRepo,
  repoScopes,
  toolkitReposOf,
  visibleToolkitPacks,
} from './assets/toolkit-model';

export { KIND_KEY, KIND_STYLES } from './assets/toolkit-model';

/**
 * 工具包区段（批 10，批 3 增旧副本警示，仓库维度改批 6）：**以仓库 namespace 为一级**
 * 折叠块（与外层 Skills 同源），市场里的包文件夹为二级，包行为三级——不再按
 * 「Claude Plugins / 表面工具包」这种成分切法分堆（那种切法看不出包属于哪个市场）。
 * 形态与开关粒度不变：CC 原生包 + mods 走「全局安装 + 项目启用」的整包启停，
 * 其余按本项目落盘；行尾卸载按钮 + 热重载由 daemon 负责。运行态页签按包的
 * manifest targets 过滤（CC 包 targets=['claude']，codex 页签自然不见）。
 */
export function ToolkitSection({
  projectId,
  runtimeTab = 'all',
  scope = 'project',
}: {
  projectId: number;
  runtimeTab?: Harness | 'all';
  /** 视图落点（拍板 7-5）：project = 既有 toolkit 管线；user（全局配置区）=
   *  CC 落地包行改走 user 档安装 + user 档启停覆写，不借道锚点项目。 */
  scope?: AssetScope;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const { packs, legacyCopies, pluginRows, fb, rowBusy, toggle, cycleUserEnable, uninstall, cleanupLegacy } =
    useToolkit(projectId, scope);
  // 折叠集记「折叠起来的」：默认全展开（包行本身就是可操作面，藏起来反而要点两下）。
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  // 只分渲染组，不动数据：pack 列表仍单次拉取，toggle/清理逻辑共享同一份。
  // 可见性按 manifest targets 数据行驱动（§6-4 收编）：CC 原生包与 mods 的
  // targets = ['claude']，codex 运行态自然隐藏。
  const visible = useMemo(
    () => visibleToolkitPacks(packs, runtimeTab, scope),
    [packs, runtimeTab, scope],
  );

  const repos = useMemo(() => toolkitReposOf(visible), [visible]);
  const allFoldKeys = repos.flatMap((r) => [
    r.key,
    ...(isFlatRepo(r) ? [] : repoScopes(r).map((s) => `${r.key}:${s.key}`)),
  ]);
  const anyExpanded = collapsed.size === 0;

  /** 默认全折叠：数据到达时把各级 key 一次性铺满折叠集；用户自己动过之后不再自动铺。 */
  const userTouchedFold = useRef(false);
  useEffect(() => {
    if (userTouchedFold.current || allFoldKeys.length === 0) return;
    setCollapsed(new Set(allFoldKeys));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 以 join 串做指纹，避免数组新引用每渲染都触发
  }, [allFoldKeys.join('|')]);
  const toggleFold = (key: string): void => {
    userTouchedFold.current = true;
    setCollapsed((prev) => toggleIn(prev, key));
  };

  if (packs === null) {
    return <p className="text-xs text-neutral-600">{t('toolkit.loading')}</p>;
  }

  const renderPack = (p: ToolkitPack) => (
    <ToolkitPackRow
      key={`${p.provenance}:${p.sourceRoot}:${p.id}`}
      pack={p}
      pluginRows={pluginRows}
      scope={scope}
      fb={fb}
      rowBusy={rowBusy}
      onToggle={toggle}
      onCycleUserEnable={cycleUserEnable}
      onUninstall={uninstall}
    />
  );

  return (
    <div className="space-y-2">
      {/* 存量项目插件位旧副本（CC 不加载的死数据）警示 + 显式清理 */}
      {legacyCopies.length > 0 && (
        <div className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5">
          <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <div className="min-w-0 flex-1">
            <p className="text-11 font-medium text-amber-300">
              {t('toolkit.legacyTitle', { n: legacyCopies.length })}
            </p>
            <Tooltip label={legacyCopies.join('\n')}>
              <p className="truncate text-10 text-amber-200/60">
                {t('toolkit.legacyHint')}
              </p>
            </Tooltip>
          </div>
          <button
            type="button"
            className="shrink-0 rounded border border-amber-500/40 px-2 py-0.5 text-10 text-amber-200 hover:bg-amber-500/20"
            onClick={() => void cleanupLegacy()}
          >
            {t('toolkit.legacyCleanup')}
          </button>
        </div>
      )}

      {visible.length === 0 && <p className="text-xs text-neutral-600">{t('toolkit.empty')}</p>}

      {visible.length > 0 && (
        <div className="flex items-center gap-1">
          <span className="text-11 text-neutral-500">{t('toolkit.hint')}</span>
          <Tooltip
            label={anyExpanded ? t('toolkit.collapseAllGroups') : t('toolkit.expandAllGroups')}
            side="top"
            className="ml-auto"
          >
            <button
              type="button"
              onClick={() => {
                userTouchedFold.current = true;
                setCollapsed(anyExpanded ? new Set(allFoldKeys) : new Set());
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-neutral-600/50 bg-neutral-800 text-neutral-400 px-1.5 py-0.5 text-10 hover:bg-neutral-700"
            >
              {anyExpanded ? (
                <ChevronsDownUp className="h-3 w-3" />
              ) : (
                <ChevronsUpDown className="h-3 w-3" />
              )}
              {anyExpanded ? t('toolkit.collapseAll') : t('toolkit.expandAll')}
            </button>
          </Tooltip>
        </div>
      )}

      {repos.map((repo) => {
        const isLocal = repo.namespace === undefined;
        const repoCollapsed = collapsed.has(repo.key);
        const packCount = repo.groups.length;
        const allBuiltin = repo.groups.every((p) => p.provenance === 'builtin');
        return (
          <div
            key={repo.key}
            className="rounded-2xl border border-edge/[0.08] bg-neutral-900/60 overflow-hidden"
          >
            <div
              role="button"
              tabIndex={0}
              onClick={() => toggleFold(repo.key)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setCollapsed((prev) => toggleIn(prev, repo.key));
                }
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-edge/[0.03] cursor-pointer max-lg:flex-wrap"
            >
              {repoCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
              )}
              <Package className="h-3.5 w-3.5 shrink-0 text-violet-400" />
              {/* 一级 = 仓库 namespace：市场名原样显示，无市场归属的包（裸插件/
                  手加目录）并成一块「本地」——否则整页分不清包属于哪个市场。 */}
              <span className="text-xs font-semibold text-neutral-200 truncate">
                {isLocal ? t('repo.local') : repo.namespace}
              </span>
              {allBuiltin && <Badge className="bg-amber-900/40 text-amber-300">{t('toolkit.prov.builtin')}</Badge>}
              {/* 折叠条总结 tag：数量 + 启用状态数量（类型由包行徽标体现） */}
              <StatusPill
                tone={statusTone(
                  repo.groups.filter((p) => p.enabled).length,
                  repo.groups.length,
                )}
              >
                {t('repo.enabledCount', {
                  done: repo.groups.filter((p) => p.enabled).length,
                  total: repo.groups.length,
                })}
              </StatusPill>
              <Tooltip label={t('repo.namespaceTip')}>
                <span className="shrink-0 text-10 text-neutral-600">
                  {t('repo.packCount', { n: packCount })}
                </span>
              </Tooltip>
            </div>
            {!repoCollapsed && (
              <div className="px-3 pb-3 pt-1 space-y-2">
                {isFlatRepo(repo) ? (
                  <div className="space-y-1.5">{repo.groups.map(renderPack)}</div>
                ) : (
                  repoScopes(repo).map((scopeGroup) => {
                    const scopeKey = `${repo.key}:${scopeGroup.key}`;
                    const scopeCollapsed = collapsed.has(scopeKey);
                    return (
                      <div
                        key={scopeKey}
                        className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 overflow-hidden"
                      >
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => toggleFold(scopeKey)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setCollapsed((prev) => toggleIn(prev, scopeKey));
                            }
                          }}
                          className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-edge/[0.02] cursor-pointer max-lg:flex-wrap"
                        >
                          {scopeCollapsed ? (
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                          )}
                          <FolderTree className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                          {/* 二级 = 市场里的包文件夹（父级文件夹作汇总单位） */}
                          <span className="text-xs font-semibold text-neutral-300 truncate">
                            {scopeGroup.key === SCOPE_ROOT_KEY ? t('toolkit.scopeRoot') : scopeGroup.scope}
                          </span>
                          <Badge variant="skill">{scopeGroup.packs.length}</Badge>
                          {/* 汇总单位的 harness 面 = 各包 targets 并集（§6-4 收编） */}
                          {[...new Set(scopeGroup.packs.flatMap((p) => p.targets))]
                            .sort((a, b) => catalog.order.indexOf(a) - catalog.order.indexOf(b))
                            .map((h) => (
                              <AgentBadge key={h} agent={h} />
                            ))}
                        </div>
                        {!scopeCollapsed && (
                          <div className="px-3 pb-3 pt-1 space-y-1.5">
                            {scopeGroup.packs.map(renderPack)}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
