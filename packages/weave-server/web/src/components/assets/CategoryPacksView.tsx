import type {
  AssetAgent,
  AssetScope,
  McpRow,
  McpUpdate,
  PluginRuntime,
  SkillUpdate,
} from '@/lib/api';
import type { EnableOverride, ToolScope } from '@weavecode/core/tool';
import { useT } from '@/i18n/I18nProvider';
import type { OpenDetailFn, SkillGroup, SkillRow } from '@/components/SkillGrid';
import { ScopeSection } from '@/components/assets/ScopeSection';
import { AssetScopeBody } from './AssetScopeBody';
import { externalGroups, type RuntimeTab } from './category-types';
import type { ScopeCounts } from './category-model';

export function CategoryPacksView({
  projectId,
  isGlobal,
  runtimeTab,
  skills,
  groups,
  counts,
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
  isGlobal: boolean;
  runtimeTab: RuntimeTab;
  skills: SkillRow[];
  groups: SkillGroup[];
  counts: ScopeCounts;
  skillUpdates?: SkillUpdate[];
  mcp: { project: McpRow[]; local: McpRow[]; user: McpRow[] };
  mcpUpdates?: McpUpdate[];
  onUninstallSkill: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onUninstallMcp: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onCycleMcpEnable: (name: string, next: EnableOverride, harness: AssetAgent) => void | Promise<void>;
  onCyclePluginState: (
    harness: PluginRuntime,
    key: string,
    scope: ToolScope,
    state: EnableOverride,
  ) => void | Promise<void>;
  onUninstallPlugin: (harness: PluginRuntime, key: string) => void | Promise<void>;
  onOpenSkillDetail: OpenDetailFn;
}) {
  const t = useT();
  const shared = {
    projectId,
    runtimeTab,
    skillUpdates,
    mcpUpdates,
    onUninstallSkill,
    onUninstallMcp,
    onCycleMcpEnable,
    onCyclePluginState,
    onUninstallPlugin,
    onOpenSkillDetail,
  };
  return (
    <div className="space-y-3">
      {isGlobal ? (
        /* 全局模式：只有用户一段，不套第一级折叠条 */
        <AssetScopeBody
          {...shared}
          section="user"
          skills={[]}
          skillGroups={externalGroups(groups)}
          mcp={mcp.user}
        />
      ) : (
        <>
          <ScopeSection label={t('packs.groupProject')} count={counts.project}>
            <AssetScopeBody
              {...shared}
              section="project"
              skills={skills}
              skillGroups={[]}
              mcp={mcp.project}
            />
          </ScopeSection>
          <ScopeSection label={t('packs.groupLocal')} count={counts.local} defaultCollapsed>
            <AssetScopeBody
              {...shared}
              section="local"
              skills={[]}
              skillGroups={[]}
              mcp={mcp.local}
            />
          </ScopeSection>
          <ScopeSection label={t('packs.groupUser')} count={counts.user} defaultCollapsed>
            <AssetScopeBody
              {...shared}
              section="user"
              skills={[]}
              skillGroups={externalGroups(groups)}
              mcp={mcp.user}
            />
          </ScopeSection>
        </>
      )}
    </div>
  );
}
