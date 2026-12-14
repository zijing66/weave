import { useMemo, useState } from 'react';
import {
  skillSourceRuntime,
  type AssetEntry,
  type AssetAgent,
  type McpRow,
  type McpUpdate,
  type SkillUpdate,
  type UpdateReport,
  type AssetScope,
  type StatuslineSource,
  type GlobalSkillGroup,
  type GlobalSkillSource,
  type PluginRow,
  type PluginRuntime,
  type ProjectRow,
  type InstallCapabilities,
} from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import type { EnableOverride, ToolScope } from '@weavecode/core/tool';
import { HARNESS_ORDER, harnessUiOf } from '@/lib/harness-meta';
import { capabilitiesOf } from '@/lib/install-capabilities';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import {
  SkillGrid,
  groupSkillRows,
  type SkillRow,
  type SkillGroup,
  type OpenDetailFn,
} from '@/components/SkillGrid';
import { McpGrid } from '@/components/McpGrid';
import { AgentBadge } from '@/components/AgentBadge';
import { FileAssetTree } from '@/components/FileAssetTree';
import { StatuslinePanel } from '@/components/StatuslinePanel';
import { HooksPanel } from '@/components/HooksPanel';
import { ExtensionBindingsPanel } from '@/components/extensions/ExtensionBindingsPanel';
import { ToolkitSection } from '@/components/ToolkitSection';
import { ConfigSetupSteps } from '@/components/config/ConfigSetupSteps';
import { TasksPanel } from '@/components/tasks/TasksPanel';
import type { ScreenTarget } from '@/components/ScreenPane';
import { GlobalTasksOverview } from '@/components/tasks/GlobalTasksOverview';
import { OrchestrationCanvas } from '@/components/tasks/OrchestrationCanvas';
import { type MainCategory } from '@/components/CategoryBar';
import { CategorySection, ScopeSection } from '@/components/assets/ScopeSection';
import type { MessageKey } from '@/i18n/dict';
import { Code2, PackageX } from 'lucide-react';

export type Mode = 'project' | 'global';

/**
 * 资源管理页的**视图**（不是类型 tab）：以插件包为准的主视图，与只读的文件视图。
 * 原「文件/技能/MCP/插件」四 tab 层已去掉——技能与 MCP 里不属任何包的（外置）并进
 * 主视图的「外部资源」折叠块，包内的随包启停（不在此露面）。
 */
export type ResourceView = 'packs' | 'files' | 'config';

/** 视图按钮表（顺序即展示顺序）。 */
const VIEWS: { key: ResourceView; label: MessageKey }[] = [
  { key: 'config', label: 'assetView.config' },
  { key: 'packs', label: 'assetView.packs' },
  { key: 'files', label: 'assetView.files' },
];

/** 外置 = 不属于任何包的技能分组（包内的随包启停，由包行代表，不重复露面）。 */
function externalGroups<T extends { pluginKey?: string }>(groups: readonly T[]): T[] {
  return groups.filter((group) => !group.pluginKey);
}

/** Harness-tool filter for the sections on the 资源管理 page. */
export type RuntimeTab = Harness | 'all';

/** 页签数组：每个 harness 一个 + 末尾「全部」。名表单点 = harness-meta。 */
const RUNTIME_TABS: readonly RuntimeTab[] = [...HARNESS_ORDER, 'all'];

/** 摆放元数据（拍板 7-5/7-7）：视图 → 该视图可写的插件启用档。user 归全局
 *  配置区，project/local 归项目下方；新档位 = 加一行，视图与控件不写死。 */
const GROUP_VIEW_SCOPES: Record<Mode, readonly ToolScope[]> = {
  global: ['user'],
  project: ['project', 'local'],
};

export function CategoryDetail({
  projectId,
  mode,
  category,
  resourceView,
  onResourceViewChange,
  statuslineNonce,
  assets,
  globalAssets,
  homeDir,
  mcpRows,
  updates,
  globalSkillGroups,
  pluginRows,
  statuslineSource,
  installCaps,
  onUninstallSkill,
  onUninstallMcp,
  onCycleMcpEnable,
  onCyclePluginState,
  onUninstallPlugin,
  onOpenFile,
  onOpenSkillDetail,
  projects,
  onOpenSession,
  onSelectSession,
  onOpenLaunchPreview,
  onOpenLocalPreview,
  onOpenPreviewTarget,
  initialSessionId,
  screen,
}: {
  /** Anchor project id (global mode reuses it to read machine-global data). */
  projectId: number;
  mode: Mode;
  category: MainCategory;
  /** 资源管理页视图（提升到 App，切分类来回不丢）。 */
  resourceView: ResourceView;
  onResourceViewChange: (view: ResourceView) => void;
  /** Bumped when re-entering the statusline panel → remounts with a fresh tab. */
  statuslineNonce: number;
  assets: AssetEntry[];
  /** Machine-level harness files for the global 资源管理 tree. */
  globalAssets: AssetEntry[];
  /** 用户家目录（资产路由随行）：文件树 tooltip 的 `~/…` 显示形；null = 原样。 */
  homeDir: string | null;
  mcpRows: McpRow[];
  updates: UpdateReport | null;
  globalSkillGroups: GlobalSkillGroup[];
  pluginRows: PluginRow[];
  /** Statusline source, used only to render the Claude config sub-header. */
  statuslineSource: StatuslineSource | null;
  /** 安装属性矩阵（App 启动拉取）：类别面按此派生，不按 harness 名硬判。 */
  installCaps: InstallCapabilities | null;
  onUninstallSkill: (name: string, scope: AssetScope, agent?: AssetAgent) => void | Promise<void>;
  onUninstallMcp: (name: string, scope: AssetScope, agent?: AssetAgent) => void | Promise<void>;
  /** MCP 启停三态循环：落盘与行刷新由 App 统一负责。 */
  onCycleMcpEnable: (name: string, next: EnableOverride) => void | Promise<void>;
  /** 插件逐档启用覆写循环（§4 ②推广）：交语义（harness + 键 + 档位 + 下一态）。 */
  onCyclePluginState: (
    runtime: PluginRuntime,
    key: string,
    scope: ToolScope,
    state: EnableOverride,
  ) => void | Promise<void>;
  /** 卸载 CC 插件包（harness 级，按注册键；市场副本保留）。 */
  onUninstallPlugin: (runtime: PluginRuntime, key: string) => void | Promise<void>;
  onOpenFile: (relPath: string) => void;
  onOpenSkillDetail: OpenDetailFn;
  /** 全局任务总览的项目名映射与跳转入口。 */
  projects: ProjectRow[];
  onOpenSession: (projectId: number, sessionId: string) => void;
  onOpenLaunchPreview?: (
    instanceId: string,
    label: string,
    transport?: 'webrtc' | 'jpeg',
    source?: 'browser' | 'desktop',
  ) => void;
  /** 任务视图里选中会话 → 写 URL（三级位置）。 */
  onSelectSession: (sessionId: string | null) => void;
  /** 全局总览跳进项目任务视图时的初始选中会话。 */
  initialSessionId?: string;
  /** 本机预览选择器入口（没有 launch 实例时）。 */
  onOpenLocalPreview?: (projectId: number, label: string) => void;
  /** 直接开一个发现到的预览目标（自动触发用）。 */
  onOpenPreviewTarget?: (pick: {
    projectId: number;
    target: string;
    label: string;
    source: 'browser' | 'desktop' | 'cdp';
  }) => void;
  /** 右栏内嵌的实时画面（与对话互斥；null = 不摆）。 */
  screen?: { target: ScreenTarget; onClose: () => void; onToggleFull: () => void } | null;
}) {
  const isGlobal = mode === 'global';
  const scope: AssetScope = isGlobal ? 'user' : 'project';
  const t = useT();

  // 资产面板动作的按钮级反馈（FeedbackIcon 三态 + toast）已随按钮本体落位：
  // SkillGrid / McpGrid / FileAssetTree 各自 fb.run 自洽（App 的 handler 失败
  // 必抛，由各按钮的 fail 文案统一报错），这里只透传。

  // Harness-tool tab: globally effective skills differ per tool, so the asset
  // categories filter by runtime instead of mixing them.
  const [runtimeTab, setRuntimeTab] = useState<RuntimeTab>(HARNESS_ORDER[0] ?? 'claude');
  const showRuntimeTabs = category === 'files' || category === 'personalization';

  // Project mode: a flat skill list from the project's own .claude/skills/ and
  // .codex/skills/, filtered by the runtime tab.
  const skills = useMemo<SkillRow[]>(
    () =>
      isGlobal
        ? []
        : groupSkillRows(assets).filter(
            (s) => runtimeTab === 'all' || s.agent === runtimeTab,
          ),
    [isGlobal, runtimeTab, assets],
  );

  // Machine-wide skill groups (personal + plugin, Claude + Codex), decorated
  // with live plugin enable state for the toggle badges. Built in BOTH modes:
  // global mode renders them as editable groups; project mode renders them
  // read-only beneath the project's own skills. Filtered by the runtime tab.
  const groups = useMemo<SkillGroup[]>(() => {
    const filtered =
      runtimeTab === 'all'
        ? globalSkillGroups
        : globalSkillGroups.filter((g) => g.source.startsWith(runtimeTab));
    return filtered.map((g) => {
      const runtime: PluginRuntime | null = skillSourceRuntime(g.source);
      const isRow = (r: PluginRow) => r.harness === runtime && r.key === g.pluginKey;
      const rows = g.pluginKey && runtime ? pluginRows.filter(isRow) : [];
      const enabled =
        g.pluginKey && runtime ? rows.some((r) => r.effective) : undefined;
      // 逐档启用面（§4 ②推广·摆放）：只投影本视图可写的档（user 归全局、
      // project/local 归项目），enable 为 null 的面无启停语义不进。
      const viewScopes = GROUP_VIEW_SCOPES[mode];
      const scopeStates = rows
        .filter((r) => viewScopes.includes(r.scope) && r.enable !== null)
        .map((r) => ({ scope: r.scope, enable: r.enable!, installScopes: r.installScopes }));
      return {
        label: g.label,
        source: g.source,
        pluginKey: g.pluginKey,
        // 服务端已按 harness 面拆好市场名；前端只透传，不解析键形。
        namespace: g.namespace,
        ...(g.description ? { description: g.description } : {}),
        enabled,
        // §6-4 卸载门控去硬编码：该 harness 的插件行有安装面（installScopes
        // 非空）→ 可整包卸载，不再写死 runtime === 'claude'。
        installSurface:
          g.pluginKey && runtime ? rows.some((r) => r.installScopes.length > 0) : undefined,
        ...(scopeStates.length > 0 ? { scopeStates } : {}),
        skills: g.skills.map((k) => ({
          name: k.name,
          scope: 'user' as const,
          files: [],
          source: g.source as GlobalSkillSource,
          pluginKey: g.pluginKey,
          form: k.form,
          ...(k.description ? { description: k.description } : {}),
          // 全局行也带上 runtime：卡片据此显示 claude/codex 徽标，且「本地」把两个
          // personal 组合并成一个扁平网格时，同名技能仍能有唯一 key。
          // （抽屉只在项目态消费 agent，全局态分支不读它。）
          ...(runtime ? { agent: runtime } : {}),
        })),
      };
    });
  }, [mode, globalSkillGroups, pluginRows, runtimeTab]);

  // MCP rows for the active runtime tab，按范围段分组（三级折叠口径）：
  // project / local（宿主项目私有段，~/.claude.json）/ user 各一段。'all' 合并全部。
  const mcpOfTab = useMemo(() => {
    const ofTab = mcpRows.filter((r) => runtimeTab === 'all' || r.harness === runtimeTab);
    return {
      project: ofTab.filter((r) => r.scope === 'project'),
      local: ofTab.filter((r) => r.scope === 'local'),
      user: ofTab.filter((r) => r.scope === 'user'),
    };
  }, [mcpRows, runtimeTab]);

  const skillUpdates = updates?.skills.filter((u) => u.scope === scope);
  // MCP updates visibility via the install matrix（与 use-asset-mutations 同源）：
  // harness 在当前 scope 无 MCP 面（如 codex 的 user-only 档）→ 更新行不随当前
  // scope 收起、只要该 harness 页签可见就显示；有面的 harness 按当前 scope 过滤。
  const mcpUpdates = updates?.mcp.filter((u) => {
    const h = u.agent;
    if (h) {
      const visible = runtimeTab === 'all' || runtimeTab === h;
      if (!visible) return false;
      const surface = capabilitiesOf('mcp', installCaps).surfaces.find((s) => s.harness === h);
      return !surface || surface.scopes.includes(u.scope) || surface.scopes[0] === u.scope;
    }
    return u.scope === scope && (runtimeTab === 'all' || runtimeTab === (HARNESS_ORDER[0] ?? 'claude'));
  });
  const fileUpdates = updates?.files.filter((u) => u.scope === scope);

  // 资源管理文件树：只按 runtime tab 过滤（只信服务端给的 agent），
  // 类型显隐交给树内 chips（tagsOf）。
  const treeAssets = useMemo(
    () => assets.filter((a) => runtimeTab === 'all' || a.agent === runtimeTab),
    [assets, runtimeTab],
  );

  // 全局资源文件：同一过滤跑在机器级（~/.claude + ~/.codex）行上。
  const globalTreeAssets = useMemo(
    () => globalAssets.filter((a) => runtimeTab === 'all' || a.agent === runtimeTab),
    [globalAssets, runtimeTab],
  );

  // 三个范围段折叠条上的总结数（包行数由段内 ToolkitSection 自持，不进此数）。
  const userSkillCount = externalGroups(groups).reduce((n, g) => n + g.skills.length, 0);
  const projectCount = skills.length + mcpOfTab.project.length;
  const localCount = mcpOfTab.local.length;
  const userCount = userSkillCount + mcpOfTab.user.length;

  return (
    <div
      // px-2/pt-2 对齐分类卡的 p-2（内容左缘/上缘与卡区同基准，任务两栏
      // 不再贴主区边）。
      className="space-y-4 h-full px-2 pt-2"
    >
      {showRuntimeTabs && (
        <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5 w-fit">
          {RUNTIME_TABS.map((tab) => (
            <Tooltip
              key={tab}
              label={
                tab === 'all'
                  ? t('category.tabAllTip')
                  : t('category.tabToolTip', { tool: harnessUiOf(tab).tooltip })
              }
            >
              <button
                onClick={() => setRuntimeTab(tab)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
                  runtimeTab === tab
                    ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                    : 'text-neutral-500 hover:text-neutral-300',
                )}
              >
                {tab === 'all' ? t('category.tabAll') : harnessUiOf(tab).label}
              </button>
            </Tooltip>
          ))}
        </div>
      )}

      {/* 资源管理页：**视图**切换（插件包为主 / 查看文件只读）——不再是类型 tab 层 */}
      {category === 'files' && (
        <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5 w-fit">
          {VIEWS.map((view) => (
            <button
              key={view.key}
              onClick={() => onResourceViewChange(view.key)}
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
                resourceView === view.key
                  ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                  : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {t(view.label)}
            </button>
          ))}
        </div>
      )}

      {/* 查看文件（只读视图）：目录树照旧按类型 chips 筛选，但**不给管理动作**
          ——装/卸/启停归主视图（插件包/外部资源），这里只负责看。 */}
      {category === 'files' &&
        resourceView === 'files' &&
        !isGlobal &&
        (treeAssets.length === 0 ? (
          runtimeTab !== 'claude' && runtimeTab !== 'all' ? (
            <RuntimePlaceholder
              harness={runtimeTab}
              text={
                runtimeTab === 'codex'
                  ? t('category.codexFilesPlaceholder')
                  : t('category.emptyFilesOtherHarness', {
                      harness: harnessUiOf(runtimeTab).label,
                    })
              }
            />
          ) : (
            <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 flex flex-col items-center justify-center text-center gap-3">
              <PackageX className="h-8 w-8 text-neutral-600" />
              <p className="text-xs text-neutral-500">{t('category.emptyFilesProject')}</p>
            </div>
          )
        ) : (
          <FileAssetTree
            scope={scope}
            assets={treeAssets}
            updates={fileUpdates}
            onOpenFile={onOpenFile}
            home={homeDir}
          />
        ))}

      {category === 'files' &&
        resourceView === 'files' &&
        isGlobal &&
        (globalTreeAssets.length === 0 ? (
          <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 flex flex-col items-center justify-center text-center gap-3">
            <PackageX className="h-8 w-8 text-neutral-600" />
            <div>
              <p className="text-sm font-medium text-neutral-300">{t('category.globalFilesTitle')}</p>
              <p className="text-xs text-neutral-500 mt-1 max-w-xs">
                {t('category.emptyFilesGlobalDesc')}
              </p>
            </div>
          </div>
        ) : (
          <FileAssetTree
            scope={scope}
            assets={globalTreeAssets}
            updates={fileUpdates}
            onOpenFile={onOpenFile}
            home={homeDir}
          />
        ))}

      {/* 配置视图：步骤条 = 页面骨架（四步通用：安装/登录与网关/模型/通用配置），下方内容区随步整体切换 */}
      {category === 'files' && resourceView === 'config' && runtimeTab !== 'all' && (
        <ConfigSetupSteps
          harness={runtimeTab}
          projectId={isGlobal ? null : projectId}
          key={`${projectId}-${isGlobal ? 'global' : 'project'}-${runtimeTab}`}
        />
      )}

      {category === 'files' && resourceView === 'packs' && (
        <div className="space-y-3">
          {isGlobal ? (
            /* 全局模式：只有用户一段，不套第一级折叠条 */
            <AssetScopeBody
              projectId={projectId}
              runtimeTab={runtimeTab}
              section="user"
              skills={[]}
              skillGroups={externalGroups(groups)}
              skillUpdates={skillUpdates}
              mcp={mcpOfTab.user}
              mcpUpdates={mcpUpdates}
              onUninstallSkill={onUninstallSkill}
              onUninstallMcp={onUninstallMcp}
              onCycleMcpEnable={onCycleMcpEnable}
              onCyclePluginState={onCyclePluginState}
              onUninstallPlugin={onUninstallPlugin}
              onOpenSkillDetail={onOpenSkillDetail}
            />
          ) : (
            <>
              <ScopeSection label={t('packs.groupProject')} count={projectCount}>
                <AssetScopeBody
                  projectId={projectId}
                  runtimeTab={runtimeTab}
                  section="project"
                  skills={skills}
                  skillGroups={[]}
                  skillUpdates={skillUpdates}
                  mcp={mcpOfTab.project}
                  mcpUpdates={mcpUpdates}
                  onUninstallSkill={onUninstallSkill}
                  onUninstallMcp={onUninstallMcp}
                  onCycleMcpEnable={onCycleMcpEnable}
                  onCyclePluginState={onCyclePluginState}
                  onUninstallPlugin={onUninstallPlugin}
                  onOpenSkillDetail={onOpenSkillDetail}
                />
              </ScopeSection>
              <ScopeSection label={t('packs.groupLocal')} count={localCount} defaultCollapsed>
                <AssetScopeBody
                  projectId={projectId}
                  runtimeTab={runtimeTab}
                  section="local"
                  skills={[]}
                  skillGroups={[]}
                  skillUpdates={skillUpdates}
                  mcp={mcpOfTab.local}
                  mcpUpdates={mcpUpdates}
                  onUninstallSkill={onUninstallSkill}
                  onUninstallMcp={onUninstallMcp}
                  onCycleMcpEnable={onCycleMcpEnable}
                  onCyclePluginState={onCyclePluginState}
                  onUninstallPlugin={onUninstallPlugin}
                  onOpenSkillDetail={onOpenSkillDetail}
                />
              </ScopeSection>
              <ScopeSection label={t('packs.groupUser')} count={userCount} defaultCollapsed>
                <AssetScopeBody
                  projectId={projectId}
                  runtimeTab={runtimeTab}
                  section="user"
                  skills={[]}
                  skillGroups={externalGroups(groups)}
                  skillUpdates={skillUpdates}
                  mcp={mcpOfTab.user}
                  mcpUpdates={mcpUpdates}
                  onUninstallSkill={onUninstallSkill}
                  onUninstallMcp={onUninstallMcp}
                  onCycleMcpEnable={onCycleMcpEnable}
                  onCyclePluginState={onCyclePluginState}
                  onUninstallPlugin={onUninstallPlugin}
                  onOpenSkillDetail={onOpenSkillDetail}
                />
              </ScopeSection>
            </>
          )}
        </div>
      )}

      {category === 'weave' && (
        <>
          <HooksPanel projectId={projectId} mode={mode} />
          {/* 会话扩展绑定（批 3）：项目设置内嵌 section——与规则面板同区从属，不立第三套平级面 */}
          {!isGlobal && <ExtensionBindingsPanel projectId={projectId} />}
        </>
      )}

      {/* 任务：项目级 = 分组事件链视图；全局级 = 跨项目只读总览 */}
      {category === 'tasks' &&
        (isGlobal ? (
          <GlobalTasksOverview projects={projects} onOpenSession={onOpenSession} />
        ) : (
          <TasksPanel
            projectId={projectId}
            initialSessionId={initialSessionId}
            onSelectSession={onSelectSession}
            onOpenLaunchPreview={onOpenLaunchPreview}
            onOpenLocalPreview={onOpenLocalPreview}
            onOpenPreviewTarget={onOpenPreviewTarget}
            screen={screen}
            projectLabel={projects.find((p) => p.id === projectId)?.name ?? ''}
            harnesses={projects.find((p) => p.id === projectId)?.harnesses ?? []}
          />
        ))}

      {/* 编排：全局 = 全部编排（节点跨项目、按项目分组）；项目 = 该项目起的那些（全局的子集）。 */}
      {category === 'orchestrate' && (
        <OrchestrationCanvas projectId={isGlobal ? null : projectId} projects={projects} />
      )}

      {/* personalization 面按能力矩阵派生：有 statusline 面（tui 可注入）的
          harness 才有该面；页签覆盖任一有面 harness 即显示。 */}
      {category === 'personalization' &&
        (runtimeTab === 'all' ||
          installCaps?.statusline.some(
            (s) => s.harness === runtimeTab && s.tui === 'injectable',
          )) && (
        <div className="space-y-3">
          <p className="text-11 text-neutral-500">
            {isGlobal
              ? t('category.personalizationGlobal')
              : t('category.personalizationProject')}
            {statuslineSource && (
              <span className="ml-2">
                {t('category.statuslineSource', {
                  source:
                    statuslineSource === 'custom'
                      ? t('category.statuslineCustom')
                      : t('category.statuslineFollowGlobal'),
                })}
              </span>
            )}
          </p>
          <StatuslinePanel
            key={`${projectId}-${isGlobal ? 'global' : 'project'}-${statuslineNonce}`}
            projectId={projectId}
            initialTab={isGlobal ? 'global' : 'project'}
            harness={runtimeTab === 'all' ? 'claude' : runtimeTab}
          />
        </div>
      )}

      {/* 无 statusline 面的页签（codex / 全部 / 未来 harness）显示「无对等个性化」占位。 */}
      {category === 'personalization' &&
        !installCaps?.statusline.some(
          (s) => s.harness === runtimeTab && s.tui === 'injectable',
        ) && (
        <RuntimePlaceholder
          harness={runtimeTab === 'all' ? 'codex' : runtimeTab}
          text={
            runtimeTab === 'all' || runtimeTab === 'codex'
              ? t('category.codexPersonalizationPlaceholder')
              : t('category.personalizationUnsupported', {
                  harness: harnessUiOf(runtimeTab).label,
                })
          }
        />
      )}
    </div>
  );
}

/** 一个范围段（项目/用户）的类别折叠体：Plugins（ToolkitSection，自带仓库级折叠）→
 *  Skills（外置）→ MCP。数据由调用方按段选好，这里只管类别折叠条与渲染。 */
function AssetScopeBody({
  projectId,
  runtimeTab,
  section,
  skills,
  skillGroups,
  skillUpdates,
  mcp,
  mcpUpdates,
  onUninstallSkill,
  onUninstallMcp,
  onCycleMcpEnable,
  onCyclePluginState,
  onUninstallPlugin,
  onOpenSkillDetail,
}: {
  projectId: number;
  runtimeTab: RuntimeTab;
  section: AssetScope;
  skills: SkillRow[];
  skillGroups: SkillGroup[];
  skillUpdates?: SkillUpdate[];
  mcp: McpRow[];
  mcpUpdates?: McpUpdate[];
  onUninstallSkill: (name: string, scope: AssetScope, agent?: AssetAgent) => void | Promise<void>;
  onUninstallMcp: (name: string, scope: AssetScope, agent?: AssetAgent) => void | Promise<void>;
  onCycleMcpEnable: (name: string, next: EnableOverride) => void | Promise<void>;
  onCyclePluginState: (
    runtime: PluginRuntime,
    key: string,
    scope: ToolScope,
    state: EnableOverride,
  ) => void | Promise<void>;
  onUninstallPlugin: (runtime: PluginRuntime, key: string) => void | Promise<void>;
  onOpenSkillDetail: OpenDetailFn;
}) {
  const t = useT();
  // local 段只有 MCP（该档目前无 skills/plugins 面）——只渲染一块，不摆空壳。
  const mcpOnly = section === 'local';
  return (
    <>
      {!mcpOnly && (
      <CategorySection label={t('packs.sectionPlugins')}>
        <ToolkitSection
          projectId={projectId}
          runtimeTab={runtimeTab}
          scope={section}
        />
      </CategorySection>
      )}
      {!mcpOnly && (
      <CategorySection label={t('packs.sectionSkills')} count={section === 'project' ? skills.length : skillGroups.reduce((n, g) => n + g.skills.length, 0)}>
        {section === 'project' ? (
          <SkillGrid
            skills={skills}
            updates={skillUpdates}
            empty={runtimeTab === 'codex' ? t('category.emptySkillsProjectCodex') : t('category.emptySkillsProject')}
            onUninstallSkill={onUninstallSkill}
            onOpenDetail={onOpenSkillDetail}
            onCyclePluginState={onCyclePluginState}
            onUninstallPlugin={onUninstallPlugin}
          />
        ) : (
          <SkillGrid
            groups={skillGroups}
            updates={skillUpdates}
            empty={runtimeTab === 'codex' ? t('category.emptySkillsGlobalCodex') : t('category.emptySkillsGlobal')}
            onUninstallSkill={onUninstallSkill}
            onOpenDetail={onOpenSkillDetail}
            onCyclePluginState={onCyclePluginState}
            onUninstallPlugin={onUninstallPlugin}
          />
        )}
      </CategorySection>
      )}
      <CategorySection label={t('packs.sectionMcp')} count={mcp.length}>
        <McpGrid
          rows={mcp}
          scope={section}
          updates={mcpUpdates}
          empty={runtimeTab === 'codex' ? t('category.emptyMcpCodex') : section === 'project' ? t('category.emptyMcpProject') : section === 'local' ? t('category.emptyMcpLocal') : t('category.emptyMcpGlobal')}
          onUninstallMcp={onUninstallMcp}
          onCycleMcpEnable={onCycleMcpEnable}
        />
      </CategorySection>
    </>
  );
}

/** Shown for a non-claude harness tab in categories whose data source is Claude-only. */
function RuntimePlaceholder({ harness, text }: { harness: Harness; text: string }) {
  return (
    <div className="rounded-xl border border-dashed border-edge/[0.1] bg-neutral-900/40 p-8 flex flex-col items-center justify-center text-center gap-3">
      <Code2 className="h-8 w-8 text-neutral-600" />
      <AgentBadge agent={harness} />
      <p className="text-xs text-neutral-500 max-w-xs">{text}</p>
    </div>
  );
}
