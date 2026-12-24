import { useMemo } from 'react';
import {
  type AssetAgent,
  type AssetEntry,
  type AssetScope,
  type GlobalSkillGroup,
  type GlobalSkillSource,
  type HookRule,
  type McpRow,
  type OrchestrationRow,
  type PluginRow,
  type ProjectRow,
  type SessionRow,
  type StatuslineSource,
  type UpdateReport,
} from '@/lib/api';
import { countEffectiveSkills } from '@/lib/skill-stats';
import { pluginEffective } from '@/hooks/use-asset-mutations';
import type { CategoryBarData } from '@/components/CategoryBar';
import { useArchitectureOverview } from '@/components/architecture/use-architecture-queries';

export interface DrawerSkill {
  name: string;
  scope: AssetScope;
  source?: GlobalSkillSource;
  pluginKey?: string;
  harness: AssetAgent;
}

/** 分类卡计数 / 资源管理页数据派生 + 文件预览/技能抽屉的选中资产。 */
export function useDashboardCategory({
  globalMode,
  selected,
  allSessions,
  orchestrations,
  hookRules,
  mcpRows,
  assets,
  globalAssets,
  globalSkillGroups,
  pluginRows,
  updates,
  statuslineSource,
  selectedFile,
  drawerSkill,
}: {
  globalMode: boolean;
  selected: ProjectRow | null;
  allSessions: SessionRow[] | null;
  orchestrations: OrchestrationRow[];
  hookRules: HookRule[];
  mcpRows: McpRow[];
  assets: AssetEntry[];
  globalAssets: AssetEntry[];
  globalSkillGroups: GlobalSkillGroup[];
  pluginRows: PluginRow[];
  updates: UpdateReport | null;
  statuslineSource: StatuslineSource | null;
  selectedFile: string | null;
  drawerSkill: DrawerSkill | null;
}) {
  const assetCounts = useMemo(() => {
    const skillNames = new Set<string>();
    for (const a of assets) {
      if (a.category === 'skill') {
        const n = a.relPath.match(/^[^/]+\/skills\/([^/]+)\//)?.[1];
        if (n) skillNames.add(n);
      }
    }
    // 项目档计数 = 行随身判据（installScopes 含 project 的行才有项目档启停面，
    // 与 categoryData 的 machineMcp 同一条 §4 收编口径，不点名 harness）。
    const mcp = mcpRows.filter((r) => r.installScopes.includes('project')).length;
    return { skill: skillNames.size, mcp };
  }, [assets, mcpRows]);

  // Machine-wide skills actually in effect: a plugin group that is switched
  // off contributes nothing. The enable state is re-derived from the live map
  // (same rule as the section pills in CategoryDetail) rather than trusting
  // the group's own `enabled`, which the server can have stale.
  const effectiveGlobalSkills = useMemo(
    () =>
      countEffectiveSkills(
        globalSkillGroups.map((g) => {
          const enabled =
            g.pluginKey
              ? pluginEffective(pluginRows, g.harness, g.pluginKey)
              : undefined;
          return { enabled, skills: g.skills };
        }),
      ).effective,
    [globalSkillGroups, pluginRows],
  );

  const architectureOverview = useArchitectureOverview(globalMode ? null : (selected?.id ?? null));
  const architectureState: CategoryBarData['architectureState'] = globalMode
    ? 'global'
    : architectureOverview.data === undefined
      ? 'loading'
      : architectureOverview.data.indexed
        ? 'ready'
        : 'unindexed';
  const architectureFiles = architectureState === 'ready' ? architectureOverview.data!.counts.files : null;
  const architectureViolations =
    architectureState === 'ready' ? (architectureOverview.data!.health?.violationCount ?? null) : null;
  const architecturePending = architectureOverview.data?.health?.pendingProposals ?? 0;

  const categoryData = useMemo<CategoryBarData>(() => {
    // 无 project 档的 harness MCP 行属机器级，两个视图都计数（其页签
    // 两视图可见）；判据 = 行随身带的 installScopes（§4 收编：不再点名 harness）。
    const machineMcp = mcpRows.filter((r) => !r.installScopes.includes('project')).length;
    const scopedMcp = (s: AssetScope) =>
      mcpRows.filter((r) => r.installScopes.includes('project') && r.scope === s).length;
    if (globalMode) {
      const outdatedSkills = (updates?.skills ?? []).filter(
        (u) => u.scope === 'user' && u.outdated,
      ).length;
      const outdatedMcp = (updates?.mcp ?? []).filter(
        (u) => u.scope === 'user' && u.outdated,
      ).length;
      return {
        // machine-wide skills in effect + MCP servers + the global file tree
        // (machine-level harness files) — the merged 资源管理 card count
        files:
          effectiveGlobalSkills +
          scopedMcp('user') +
          machineMcp +
          globalAssets.length,
        outdated: outdatedSkills + outdatedMcp,
        // The global view IS the template — a 跟随全局 badge would be noise.
        statuslineSource: null,
        hooksRules: hookRules.length,
        sessions: allSessions?.length ?? 0,
        orchestrations: orchestrations.length,
        architectureState: 'global',
        architectureFiles: null,
        architectureViolations: null,
        architecturePending: 0,
      };
    }
    const otherCount = assets.filter((a) => a.category !== 'skill' && a.category !== 'mcp').length;
    return {
      // project skills + machine-wide skills in effect + this view's MCP
      // servers + every other file asset — the page shows them together under
      // the 资源管理 card
      files:
        assetCounts.skill +
        effectiveGlobalSkills +
        scopedMcp('project') +
        machineMcp +
        otherCount,
      outdated:
        (updates?.skills ?? []).filter((u) => u.outdated).length +
        (updates?.mcp ?? []).filter((u) => u.outdated).length,
      statuslineSource,
      // same rule as the server's ?projectId= filter: global rules + own rules
      hooksRules: hookRules.filter(
        (r) => r.projectId === null || r.projectId === selected?.id,
      ).length,
      sessions: (allSessions ?? []).filter((s) => s.projectId === selected?.id).length,
      // 项目编排 = 起点在该项目的那些（与画布的服务端过滤同口径）。
      orchestrations: orchestrations.filter((o) => o.projectId === selected?.id).length,
      architectureState,
      architectureFiles,
      architectureViolations,
      architecturePending,
    };
  }, [
    globalMode,
    globalSkillGroups,
    mcpRows,
    updates,
    assets,
    globalAssets,
    assetCounts,
    pluginRows,
    effectiveGlobalSkills,
    statuslineSource,
    hookRules,
    selected,
    allSessions,
    orchestrations,
    architectureState,
    architectureFiles,
    architectureViolations,
    architecturePending,
  ]);

  // Asset entry backing the open file preview — supplies the agent badge in
  // the drawer header. Missing rows (cache lag) leave the agent badge unset.
  const selectedAsset = useMemo<AssetEntry | null>(() => {
    if (!selectedFile) return null;
    const pool = globalMode ? globalAssets : assets;
    return pool.find((a) => a.relPath === selectedFile) ?? null;
  }, [globalMode, globalAssets, assets, selectedFile]);

  // Drawer data for the open skill (project-scope files; global rows have none).
  // Files match by skill-dir name + the skill's server-set agent — no harness
  // path is written into the client.
  const drawerFiles = useMemo(() => {
    if (!drawerSkill || drawerSkill.scope === 'user') return [];
    const { name, harness } = drawerSkill;
    return assets.filter((a) => {
      const skillName = a.relPath.match(/^[^/]+\/skills\/([^/]+)\//)?.[1];
      return skillName === name && (!harness || a.harness === harness);
    });
  }, [drawerSkill, assets]);

  const drawerUpdate = useMemo(
    () =>
      drawerSkill
        ? updates?.skills.find((u) => u.name === drawerSkill.name && u.scope === drawerSkill.scope)
        : undefined,
    [drawerSkill, updates],
  );

  return { categoryData, selectedAsset, drawerFiles, drawerUpdate };
}
