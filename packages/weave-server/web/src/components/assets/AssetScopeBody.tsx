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
import { SkillGrid, type OpenDetailFn, type SkillGroup, type SkillRow } from '@/components/SkillGrid';
import { McpGrid } from '@/components/McpGrid';
import { ToolkitSection } from '@/components/ToolkitSection';
import { CategorySection } from '@/components/assets/ScopeSection';
import type { RuntimeTab } from './category-types';

/** 一个范围段（项目/用户）的类别折叠体：Plugins（ToolkitSection，自带仓库级折叠）→
 *  Skills（外置）→ MCP。数据由调用方按段选好，这里只管类别折叠条与渲染。 */
export function AssetScopeBody({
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
            empty={t('category.emptySkillsProject')}
            onUninstallSkill={onUninstallSkill}
            onOpenDetail={onOpenSkillDetail}
            onCyclePluginState={onCyclePluginState}
            onUninstallPlugin={onUninstallPlugin}
          />
        ) : (
          <SkillGrid
            groups={skillGroups}
            updates={skillUpdates}
            empty={t('category.emptySkillsGlobal')}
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
          empty={section === 'project' ? t('category.emptyMcpProject') : section === 'local' ? t('category.emptyMcpLocal') : t('category.emptyMcpGlobal')}
          onUninstallMcp={onUninstallMcp}
          onCycleMcpEnable={onCycleMcpEnable}
        />
      </CategorySection>
    </>
  );
}
