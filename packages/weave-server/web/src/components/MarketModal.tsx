import { useEffect, useMemo, useRef, useState } from 'react';
import {
  type AssetAgent,
  type AssetScope,
  type FileAssetTemplate,
  type InstallCapabilities,
  type MarketItem,
  type MarketPluginAsset,
  type McpServerConfig,
  type ProjectRow,
  type SkillAsset,
} from '@/lib/api';
import { installationKeyOfRow } from '@/lib/market-rows';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DirectoryPickerModal } from '@/components/DirectoryPickerModal';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { SkillDetailDrawer } from '@/components/SkillDetailDrawer';
import { ChevronLeft, Loader2 } from 'lucide-react';
import { useMarketData } from './market/use-market-data';
import { useMarketSources } from './market/use-market-sources';
import { useMarketInstall } from './market/use-market-install';
import { bulkHarnessesOf, MCP_VIEW_ID, splitMarketSources } from './market/market-model';
import { SourceList } from './market/SourceList';
import { SourcesToolbar } from './market/SourcesToolbar';
import { MarketHeader } from './market/MarketHeader';
import { MarketBulkBar } from './market/MarketBulkBar';
import { MarketRowView } from './market/MarketRowView';
import { MarketMcpPanel } from './market/MarketMcpPanel';

/**
 * 资源市场（VS Code Extensions 式）：左源右列、搜索优先、单行 + 已装
 * N 处徽标、安装时选落点（不跟随锚定项目）。整页路由 /market 的页面体
 * （App 主区挂载，不再 portal 弹层）；ESC 分层与 useBackPop 保留，
 * onClose = 离开 /market（App 落 navigate）。
 *
 * 安装 handler 由 App 注入（use-asset-mutations 预包装，带显式 target）；
 * 装完自己 refetch /installations 刷徽标。
 */

export interface MarketModalProps {
  onClose: () => void;
  /** 安装落点候选（App 已有项目清单）。 */
  projects: ProjectRow[];
  /** 当前锚定项目（目标选择器的默认落点；null/缺省 = 全局面）。 */
  defaultProjectId?: number | null;
  /** 安装属性矩阵（GET /capabilities；目标选择器的合法性判定）。 */
  capabilities: InstallCapabilities | null;
  onInstallSkill: (
    skill: SkillAsset,
    scope: AssetScope,
    agent: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  onInstallMcp: (
    name: string,
    config: McpServerConfig,
    scope: AssetScope,
    agent: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  onInstallMcpBatch: (
    servers: Record<string, McpServerConfig>,
    scope: AssetScope,
    agent: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  onInstallFileAsset: (
    file: FileAssetTemplate,
    scope: AssetScope,
    harness: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  /** 插件包安装 = toolkit enable（恒项目落点；CC 包全局安装随 enable 发生）。 */
  onInstallPlugin: (plugin: MarketPluginAsset, target: ProjectRow) => void | Promise<void>;
  /** 卸载 handler（胶囊「灭」向）；签名与安装侧同构。 */
  onUninstallSkill: (
    name: string,
    scope: AssetScope,
    agent: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  onUninstallMcp: (
    name: string,
    scope: AssetScope,
    agent: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  onUninstallFileAsset: (
    file: FileAssetTemplate,
    scope: AssetScope,
    harness: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  /** 插件包卸载 = toolkit uninstall（恒项目落点）。 */
  onUninstallPlugin: (plugin: MarketPluginAsset, target: ProjectRow) => void | Promise<void>;
  /** 跳转：离开市场进该项目（null = 全局）的资源管理。 */
  onJumpToProject: (projectId: number | null) => void;
  /** 锚定项目 id（全局/项目详情抽屉取文件用；市场页无锚定 → 0 占位）。 */
  projectId: number;
}

export function MarketModal({
  onClose,
  projects,
  capabilities,
  onInstallSkill,
  onInstallMcp,
  onInstallMcpBatch,
  onInstallFileAsset,
  onInstallPlugin,
  onUninstallSkill,
  onUninstallMcp,
  onUninstallFileAsset,
  onUninstallPlugin,
  onJumpToProject,
  projectId,
}: MarketModalProps) {
  const t = useT();
  const { show } = useToast();
  const fb = useActionFeedback();

  /** 当前选中源；null = 空面板（来源列表态）。MCP 配置走头部按钮，不是默认页。 */
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [expandedUid, setExpandedUid] = useState<string | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** 位置弹层锚定的行键（installationKeyOfRow 形）。 */
  const [locationsKey, setLocationsKey] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<MarketItem | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  /** 多选批操作：选中行 uid 集 + 开关态（有选中即开）。 */
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkSelected, setBulkSelected] = useState<string[]>([]);
  /** 详情查看（SkillDetailDrawer 走市场通道）：行 uid → {libraryId, rel}。 */
  const [viewing, setViewing] = useState<{ uid: string; name: string; libraryId: number; rel: string } | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const {
    market,
    sharedMcp,
    installIndex,
    reloadInstallations,
    reloadSharedMcp,
    refreshMarket,
    queryClient,
    searching,
    loadingLib,
    queryError,
    rows,
  } = useMarketData({ selectedId, query });
  const sources = useMarketSources({
    selectedId,
    setSelectedId,
    refreshMarket,
    queryClient,
    fb,
    show,
    t,
  });
  const { installedCountOf, runInstall, runUninstall } = useMarketInstall({
    projects,
    installIndex,
    handlers: {
      onInstallSkill,
      onInstallMcp,
      onInstallFileAsset,
      onInstallPlugin,
      onUninstallSkill,
      onUninstallMcp,
      onUninstallFileAsset,
      onUninstallPlugin,
    },
    reloadInstallations,
    t,
  });

  /** ESC 逐层退：位置弹层 → 源管理 → MCP 表单 → 行展开 → 关 modal。 */
  const layerRefs = {
    locationsKey,
    sourcesOpen,
    expandedUid,
  };
  const layerRef = useRef(layerRefs);
  layerRef.current = layerRefs;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      const l = layerRef.current;
      if (l.locationsKey) setLocationsKey(null);
      else if (l.sourcesOpen) setSourcesOpen(false);
      else if (l.expandedUid) setExpandedUid(null);
      else closeRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  useBackPop(true, () => {
    const l = layerRef.current;
    if (l.locationsKey) {
      setLocationsKey(null);
      return true;
    }
    if (l.sourcesOpen) {
      setSourcesOpen(false);
      return true;
    }
    if (l.expandedUid) {
      setExpandedUid(null);
      return true;
    }
    if (query !== '') {
      setQuery('');
      return true;
    }
    closeRef.current();
    return true;
  });

  // 打开自动聚焦搜索框
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const { builtinMarkets, localMarkets, gitMarkets } = splitMarketSources(market);
  const sourceItems = [...builtinMarkets, ...localMarkets, ...gitMarkets];
  const bulkHarnesses = useMemo(
    () => bulkHarnessesOf(rows, bulkSelected, capabilities),
    [rows, bulkSelected, capabilities],
  );

  return (
    <>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={cn(
          'relative flex min-h-0 w-full flex-1 flex-col overflow-hidden bg-neutral-900 focus:outline-none',
        )}
      >
        {/* 头：标题 + 搜索 + 源管理 + MCP 表单 + 关闭 */}
        <MarketHeader
          query={query}
          setQuery={setQuery}
          searchRef={searchRef}
          sourcesOpen={sourcesOpen}
          mcpActive={selectedId === MCP_VIEW_ID}
          onToggleSources={() => setSourcesOpen((v) => !v)}
          onOpenMcp={() => setSelectedId(MCP_VIEW_ID)}
          onClose={onClose}
        />

        {/* 源管理条（导入 / 检查更新 / 一键更新） */}
        {sourcesOpen && (
          <SourcesToolbar
            marketCount={market.length}
            gitUrl={sources.gitUrl}
            setGitUrl={sources.setGitUrl}
            onGitImport={() => void sources.handleGitImport()}
            onOpenPicker={() => setPickerOpen(true)}
            onCheckUpdates={() => void sources.handleCheckUpdates()}
            onRefreshAll={() => void sources.handleRefreshAll()}
            marketStatus={sources.marketStatus}
            fb={fb}
          />
        )}

        {/* 体：左源右列 */}
        <div className="flex min-h-0 flex-1">
          {/* 左栏：市场源（搜索态置灰） */}
          <div
            className={cn(
              'w-56 shrink-0 space-y-1 overflow-y-auto border-r border-edge/[0.06] p-2 max-lg:hidden',
              searching && 'pointer-events-none opacity-40',
            )}
          >
            <p className="px-1 text-10 font-semibold uppercase text-neutral-500">
              {t('market.sources')}
            </p>
            <SourceList
              items={sourceItems}
              selectedId={selectedId}
              marketStatus={sources.marketStatus}
              checkedAt={sources.checkedAt}
              onSelect={(item) => {
                setQuery('');
                setSelectedId(item.id);
              }}
              onRemove={(it) => (it.managed ? setRemoveTarget(it) : void sources.removeItem(it))}
              onMigrate={(it) => void sources.migrateLibrary(it)}
              onCheck={(it) => void sources.handleCheckOne(it)}
              onRefresh={(it) => void sources.handleRefreshOne(it)}
              fb={fb}
            />
            {market.length === 0 && (
              <p className="px-1 text-11 text-neutral-600">{t('library.noTemplatesHint')}</p>
            )}
          </div>

          {/* 右栏：资产行清单 */}
          <div className="min-w-0 flex-1 overflow-y-auto p-2">
            {queryError && (
              <p className="mb-2 rounded bg-red-950/40 px-2 py-1.5 text-11 text-red-300">
                {errorText(queryError)}
              </p>
            )}
            {/* 多选批操作条：勾选若干资源 → 统一滑条一次装到同一落点（MCP 配置视图行内已有分段控制器，不进多选） */}
            {rows.length > 0 && (searching || (selectedId !== null && selectedId !== MCP_VIEW_ID)) && (
              <MarketBulkBar
                bulkMode={bulkMode}
                onToggleMode={() => {
                  setBulkMode((v) => !v);
                  setBulkSelected([]);
                }}
                selectedCount={bulkSelected.length}
                names={rows.filter((r) => bulkSelected.includes(r.uid)).map((r) => r.name)}
                harnesses={bulkHarnesses}
                projects={projects}
                onApply={(scope, targetProjectId, agent) => {
                  void fb.run(
                    'mkt-bulk-install',
                    async () => {
                      for (const r of rows.filter((x) => bulkSelected.includes(x.uid))) {
                        await runInstall(r, { scope, projectId: targetProjectId, agent });
                      }
                      show('success', t('market.batchSelected', { n: bulkSelected.length }));
                    },
                    { fail: (e) => t('errors.installFailed', { error: errorText(e) }) },
                  );
                }}
                loading={fb.stateOf('mkt-bulk-install') === 'loading'}
              />
            )}
            {/* <lg：来源列表（未选源时显示；左栏在 <lg 整列隐藏，这里是移动端的
                「先列表后明细」导航——与桌面左栏同构，含检查更新/移除） */}
            {!searching && selectedId === null && (
              <div className="space-y-1 lg:hidden">
                <p className="px-1 text-10 font-semibold uppercase text-neutral-500">
                  {t('market.sources')}
                </p>
                <SourceList
                  items={sourceItems}
                  selectedId={null}
                  marketStatus={sources.marketStatus}
                  checkedAt={sources.checkedAt}
                  onSelect={(item) => {
                    setQuery('');
                    setSelectedId(item.id);
                  }}
                  onRemove={(it) => (it.managed ? setRemoveTarget(it) : void sources.removeItem(it))}
                  onMigrate={(it) => void sources.migrateLibrary(it)}
                  onCheck={(it) => void sources.handleCheckOne(it)}
                  onRefresh={(it) => void sources.handleRefreshOne(it)}
                  fb={fb}
                />
              </div>
            )}

            {/* <lg：明细态的返回列表按钮 */}
            {!searching && selectedId !== null && (
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                className="mb-2 flex items-center gap-1 rounded bg-neutral-800 px-2 py-1 text-11 text-neutral-300 hover:bg-neutral-700 lg:hidden"
              >
                <ChevronLeft className="h-3 w-3" />
                {t('market.sources')}
              </button>
            )}
            {/* MCP 配置视图：聚合清单（折叠行，展开可编辑 JSON/表单）+ 手动添加 */}
            {!searching && selectedId === MCP_VIEW_ID && (
              <MarketMcpPanel
                sharedMcp={sharedMcp}
                projects={projects}
                capabilities={capabilities}
                installIndex={installIndex}
                onInstallMcp={onInstallMcp}
                onInstallMcpBatch={onInstallMcpBatch}
                onUninstallMcp={onUninstallMcp}
                reloadInstallations={reloadInstallations}
                reloadSharedMcp={reloadSharedMcp}
                show={show}
                fb={fb}
                t={t}
              />
            )}
            {(searching || (selectedId !== null && selectedId !== MCP_VIEW_ID)) && rows.length === 0 && !queryError && (
              <p className="flex items-center justify-center gap-1.5 p-6 text-center text-xs text-neutral-500">
                {loadingLib && !searching ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {t('market.loading')}
                  </>
                ) : (
                  (searching ? t('market.noResults') : t('library.scanning'))
                )}
              </p>
            )}
            {selectedId !== MCP_VIEW_ID && rows.map((row) => (
              <MarketRowView
                key={row.uid}
                row={row}
                bulkMode={bulkMode}
                bulkChecked={bulkSelected.includes(row.uid)}
                onBulkToggle={() =>
                  setBulkSelected((prev) =>
                    prev.includes(row.uid) ? prev.filter((u) => u !== row.uid) : [...prev, row.uid],
                  )
                }
                expanded={expandedUid === row.uid}
                installedCount={installedCountOf(row)}
                locations={locationsKey === installationKeyOfRow(row) ? installIndex.get(locationsKey) ?? [] : null}
                installedRows={installIndex.get(installationKeyOfRow(row)) ?? []}
                capabilities={capabilities}
                projects={projects}
                onToggle={() => setExpandedUid((prev) => (prev === row.uid ? null : row.uid))}
                onView={
                  (row.kind === 'skill' && row.skill) || (row.kind === 'plugin' && row.plugin)
                    ? () => {
                        const rel = row.kind === 'skill' ? row.skill!.relPath : row.plugin!.relPath;
                        setViewing({ uid: row.uid, name: row.name, libraryId: row.marketId, rel });
                      }
                    : null
                }
                onOpenLocations={() =>
                  setLocationsKey((prev) => (prev === installationKeyOfRow(row) ? null : installationKeyOfRow(row)))
                }
                onJumpToProject={onJumpToProject}
                onInstall={(target) =>
                  void fb.run(
                    `mkt-install:${row.uid}`,
                    async () => {
                      await runInstall(row, target);
                      show('success', t('library.installedOk', { name: row.name }));
                    },
                    { fail: (e) => t('errors.installFailed', { error: errorText(e) }) },
                  )
                }
                installState={fb.stateOf(`mkt-install:${row.uid}`)}
                onUninstall={(target) =>
                  void fb.run(
                    `mkt-install:${row.uid}`,
                    async () => {
                      await runUninstall(row, target);
                      show('success', t('skillGrid.uninstalled', { name: row.name }));
                    },
                    { fail: (e) => t('errors.uninstallFailed', { error: errorText(e) }) },
                  )
                }
              />
            ))}
          </div>
        </div>
      </div>

      <DirectoryPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onConfirm={(paths) => {
          setPickerOpen(false);
          void sources.handlePicked(paths);
        }}
        existingPaths={market.map((l) => l.path)}
      />
      <ConfirmDialog
        open={removeTarget !== null}
        title={t('library.removeMarketTitle')}
        message={t('library.removeMarketConfirm', {
          name: removeTarget?.resourceId ?? removeTarget?.path ?? '',
        })}
        confirmLabel={t('common.confirm')}
        onConfirm={() => {
          if (removeTarget) void sources.removeItem(removeTarget);
        }}
        onClose={() => setRemoveTarget(null)}
      />
      {/* 详情查看（资源管理同款查看器，市场通道取文件）：主区右侧 absolute 抽屉 */}
      {viewing && (
        <SkillDetailDrawer
          key={viewing.uid}
          projectId={projectId}
          name={viewing.name}
          scope="user"
          readOnly
          files={[]}
          outdated={false}
          custom={false}
          onUninstall={() => setViewing(null)}
          onClose={() => setViewing(null)}
          home={null}
          market={{ libraryId: viewing.libraryId, rel: viewing.rel }}
          footerHint={t('market.viewFromLibrary')}
        />
      )}
    </>
  );
}
