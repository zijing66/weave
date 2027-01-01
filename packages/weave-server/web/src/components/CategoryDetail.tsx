import { useMemo, useState } from 'react';
import {
  type AssetEntry,
  type AssetAgent,
  type McpRow,
  type UpdateReport,
  type AssetScope,
  type StatuslineSource,
  type GlobalSkillGroup,
  type PluginRow,
  type PluginRuntime,
  type ProjectRow,
  type InstallCapabilities,
} from '@/lib/api';
import type { EnableOverride, ToolScope } from '@weavecode/core/tool';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { useT } from '@/i18n/I18nProvider';
import type { OpenDetailFn } from '@/components/SkillGrid';
import { StatuslinePanel } from '@/components/StatuslinePanel';
import { HooksPanel } from '@/components/HooksPanel';
import { ExtensionBindingsPanel } from '@/components/extensions/ExtensionBindingsPanel';
import { ConfigSetupSteps } from '@/components/config/ConfigSetupSteps';
import { TasksPanel } from '@/components/tasks/TasksPanel';
import { GlobalTasksOverview } from '@/components/tasks/GlobalTasksOverview';
import { OrchestrationCanvas } from '@/components/tasks/OrchestrationCanvas';
import { ArchitecturePanel } from '@/components/architecture/ArchitecturePanel';
import { type MainCategory } from '@/components/CategoryBar';
import { RuntimePlaceholder, ResourceViewTabs, RuntimeTabs } from './assets/CategoryTabs';
import { CategoryFilesView } from './assets/CategoryFilesView';
import { CategoryPacksView } from './assets/CategoryPacksView';
import {
  mcpByScopeOf,
  mcpUpdatesOf,
  projectSkillRowsOf,
  scopeCountsOf,
  skillGroupsOf,
  skillUpdatesOf,
  treeAssetsOf,
} from './assets/category-model';
import type { Mode, ResourceView, RuntimeTab } from './assets/category-types';

export type { Mode, ResourceView, RuntimeTab } from './assets/category-types';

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
  onOpenSourceFile,
  onOpenSkillDetail,
  projects,
  onOpenSession,
  onSelectSession,
  initialSessionId,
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
  onUninstallSkill: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onUninstallMcp: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  /** MCP 启停三态循环：落盘与行刷新由 App 统一负责。 */
  onCycleMcpEnable: (name: string, next: EnableOverride, harness: AssetAgent) => void | Promise<void>;
  /** 插件逐档启用覆写循环（§4 ②推广）：交语义（harness + 键 + 档位 + 下一态）。 */
  onCyclePluginState: (
    harness: PluginRuntime,
    key: string,
    scope: ToolScope,
    state: EnableOverride,
  ) => void | Promise<void>;
  /** 卸载插件包（harness 级，按注册键；市场副本保留）。 */
  onUninstallPlugin: (harness: PluginRuntime, key: string) => void | Promise<void>;
  onOpenFile: (relPath: string) => void;
  onOpenSourceFile?: (relPath: string) => void;
  onOpenSkillDetail: OpenDetailFn;
  /** 全局任务总览的项目名映射与跳转入口。 */
  projects: ProjectRow[];
  onOpenSession: (projectId: number, sessionId: string) => void;
  /** 任务视图里选中会话 → 写 URL（三级位置）。 */
  onSelectSession: (sessionId: string | null) => void;
  /** 全局总览跳进项目任务视图时的初始选中会话。 */
  initialSessionId?: string;
}) {
  const isGlobal = mode === 'global';
  const scope: AssetScope = isGlobal ? 'user' : 'project';
  const t = useT();
  const catalog = useHarnessCatalog();

  // Harness-tool tab: globally effective skills differ per tool, so the asset
  // categories filter by runtime instead of mixing them. 默认取项目已接入 harness
  // 的首个（显式上下文），全局或未接入时不猜、落「全部」。
  const projectHarnesses = projects.find((p) => p.id === projectId)?.harnesses ?? [];
  const [runtimeTab, setRuntimeTab] = useState<RuntimeTab>(() =>
    isGlobal ? 'all' : projectHarnesses[0]?.id ?? 'all',
  );
  const showRuntimeTabs = category === 'files' || category === 'personalization';

  // Project mode: a flat skill list from the project's own .claude/skills/ and
  // .codex/skills/, filtered by the runtime tab.
  const skills = useMemo(
    () => projectSkillRowsOf(isGlobal, assets, runtimeTab),
    [isGlobal, runtimeTab, assets],
  );

  // Machine-wide skill groups (personal + plugin, Claude + Codex), decorated
  // with live plugin enable state for the toggle badges. Built in BOTH modes:
  // global mode renders them as editable groups; project mode renders them
  // read-only beneath the project's own skills. Filtered by the runtime tab.
  const groups = useMemo(
    () => skillGroupsOf({ mode, globalSkillGroups, pluginRows, runtimeTab }),
    [mode, globalSkillGroups, pluginRows, runtimeTab],
  );

  // MCP rows for the active runtime tab，按范围段分组（三级折叠口径）：
  // project / local（宿主项目私有段，~/.claude.json）/ user 各一段。'all' 合并全部。
  const mcpOfTab = useMemo(() => mcpByScopeOf(mcpRows, runtimeTab), [mcpRows, runtimeTab]);

  const skillUpdates = skillUpdatesOf(updates, scope);
  // MCP updates visibility via the install matrix（与 use-asset-mutations 同源）：
  // harness 在当前 scope 无 MCP 面（如 codex 的 user-only 档）→ 更新行不随当前
  // scope 收起、只要该 harness 页签可见就显示；有面的 harness 按当前 scope 过滤。
  const mcpUpdates = mcpUpdatesOf(updates, runtimeTab, installCaps);
  const fileUpdates = updates?.files.filter((u) => u.scope === scope);

  // 资源管理文件树：只按 runtime tab 过滤（只信服务端给的 agent），
  // 类型显隐交给树内 chips（tagsOf）。
  const treeAssets = useMemo(() => treeAssetsOf(assets, runtimeTab), [assets, runtimeTab]);

  // 全局资源文件：同一过滤跑在机器级行上。
  const globalTreeAssets = useMemo(
    () => treeAssetsOf(globalAssets, runtimeTab),
    [globalAssets, runtimeTab],
  );

  // 三个范围段折叠条上的总结数（包行数由段内 ToolkitSection 自持，不进此数）。
  const counts = scopeCountsOf({ groups, skills, mcp: mcpOfTab });

  return (
    <div
      // px-2/pt-2 对齐分类卡的 p-2（内容左缘/上缘与卡区同基准，任务两栏
      // 不再贴主区边）。
      className="space-y-4 h-full px-2 pt-2"
    >
      {showRuntimeTabs && <RuntimeTabs runtimeTab={runtimeTab} onSelect={setRuntimeTab} />}

      {/* 资源管理页：**视图**切换（插件包为主 / 查看文件只读）——不再是类型 tab 层 */}
      {category === 'files' && (
        <ResourceViewTabs resourceView={resourceView} onChange={onResourceViewChange} />
      )}

      {/* 查看文件（只读视图）：目录树照旧按类型 chips 筛选，但**不给管理动作**
          ——装/卸/启停归主视图（插件包/外部资源），这里只负责看。 */}
      {category === 'files' && resourceView === 'files' && (
        <CategoryFilesView
          isGlobal={isGlobal}
          scope={scope}
          runtimeTab={runtimeTab}
          treeAssets={treeAssets}
          globalTreeAssets={globalTreeAssets}
          fileUpdates={fileUpdates}
          onOpenFile={onOpenFile}
          homeDir={homeDir}
        />
      )}

      {/* 配置视图：步骤条 = 页面骨架（四步通用：安装/登录与网关/模型/通用配置），下方内容区随步整体切换 */}
      {category === 'files' && resourceView === 'config' && runtimeTab !== 'all' && (
        <ConfigSetupSteps
          harness={runtimeTab}
          projectId={isGlobal ? null : projectId}
          key={`${projectId}-${isGlobal ? 'global' : 'project'}-${runtimeTab}`}
        />
      )}

      {category === 'files' && resourceView === 'packs' && (
        <CategoryPacksView
          projectId={projectId}
          isGlobal={isGlobal}
          runtimeTab={runtimeTab}
          skills={skills}
          groups={groups}
          counts={counts}
          skillUpdates={skillUpdates}
          mcp={mcpOfTab}
          mcpUpdates={mcpUpdates}
          onUninstallSkill={onUninstallSkill}
          onUninstallMcp={onUninstallMcp}
          onCycleMcpEnable={onCycleMcpEnable}
          onCyclePluginState={onCyclePluginState}
          onUninstallPlugin={onUninstallPlugin}
          onOpenSkillDetail={onOpenSkillDetail}
        />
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
            projectLabel={projects.find((p) => p.id === projectId)?.name ?? ''}
            harnesses={projects.find((p) => p.id === projectId)?.harnesses ?? []}
            superagent={projects.find((p) => p.id === projectId)?.superagent === true}
          />
        ))}

      {category === 'architecture' && (
        <ArchitecturePanel
          projectId={projectId}
          mode={isGlobal ? 'global' : 'project'}
          onOpenFile={onOpenSourceFile ?? onOpenFile}
          mcpHarnesses={(projects.find((p) => p.id === projectId)?.harnesses ?? [])
            .map((h) => h.id)
            .filter((h) => installCaps?.categories.mcp.surfaces.some((s) => s.harness === h && s.scopes.includes('project')))}
        />
      )}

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
            key={`${projectId}-${isGlobal ? 'global' : 'project'}-${runtimeTab}-${statuslineNonce}`}
            projectId={projectId}
            initialTab={isGlobal ? 'global' : 'project'}
            harness={runtimeTab === 'all' ? undefined : runtimeTab}
          />
        </div>
      )}

      {/* 无 statusline 面的页签显示「无对等个性化」占位。 */}
      {category === 'personalization' &&
        runtimeTab !== 'all' &&
        !installCaps?.statusline.some(
          (s) => s.harness === runtimeTab && s.tui === 'injectable',
        ) && (
        <RuntimePlaceholder
          harness={runtimeTab}
          text={t('category.personalizationUnsupported', {
            harness: catalog.labelOf(runtimeTab),
          })}
        />
      )}
    </div>
  );
}
