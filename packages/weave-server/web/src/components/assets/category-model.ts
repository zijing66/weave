import type {
  AssetAgent,
  AssetEntry,
  GlobalSkillGroup,
  GlobalSkillSource,
  InstallCapabilities,
  McpRow,
  PluginRow,
  PluginRuntime,
  SkillUpdate,
  UpdateReport,
} from '@/lib/api';
import type { EnableOverride, ToolScope } from '@weavecode/core/tool';
import { capabilitiesOf } from '@/lib/install-capabilities';
import { groupSkillRows, type SkillGroup, type SkillRow } from './skill-grid-model';
import { GROUP_VIEW_SCOPES, type Mode, type RuntimeTab } from './category-types';

export function projectSkillRowsOf(
  isGlobal: boolean,
  assets: AssetEntry[],
  runtimeTab: RuntimeTab,
): SkillRow[] {
  if (isGlobal) return [];
  return groupSkillRows(assets).filter((s) => runtimeTab === 'all' || s.harness === runtimeTab);
}

export function skillGroupsOf({
  mode,
  globalSkillGroups,
  pluginRows,
  runtimeTab,
}: {
  mode: Mode;
  globalSkillGroups: GlobalSkillGroup[];
  pluginRows: PluginRow[];
  runtimeTab: RuntimeTab;
}): SkillGroup[] {
  const filtered =
    runtimeTab === 'all'
      ? globalSkillGroups
      : globalSkillGroups.filter((g) => g.harness === runtimeTab);
  return filtered.map((g) => {
    const harness: PluginRuntime = g.harness;
    const isRow = (r: PluginRow) => r.harness === harness && r.key === g.pluginKey;
    const rows = g.pluginKey ? pluginRows.filter(isRow) : [];
    const enabled = g.pluginKey ? rows.some((r) => r.effective) : undefined;
    // 逐档启用面（§4 ②推广·摆放）：只投影本视图可写的档（user 归全局、
    // project/local 归项目），enable 为 null 的面无启停语义不进。
    const viewScopes = GROUP_VIEW_SCOPES[mode];
    const scopeStates = rows
      .filter((r) => viewScopes.includes(r.scope) && r.enable !== null)
      .map((r) => ({ scope: r.scope, enable: r.enable!, installScopes: r.installScopes }));
    return {
      label: g.label,
      harness,
      source: g.source,
      pluginKey: g.pluginKey,
      // 服务端已按 harness 面拆好市场名；前端只透传，不解析键形。
      namespace: g.namespace,
      ...(g.description ? { description: g.description } : {}),
      enabled,
      // §6-4 卸载门控去硬编码：该 harness 的插件行有安装面（installScopes
      // 非空）→ 可整包卸载，不再写死 runtime === 'claude'。
      installSurface:
        g.pluginKey ? rows.some((r) => r.installScopes.length > 0) : undefined,
      ...(scopeStates.length > 0 ? { scopeStates } : {}),
      skills: g.skills.map((k) => ({
        name: k.name,
        scope: 'user' as const,
        files: [],
        source: g.source as GlobalSkillSource,
        pluginKey: g.pluginKey,
        form: k.form,
        ...(k.description ? { description: k.description } : {}),
        // 全局行带上 harness：卡片据此显示徽标，且「本地」把多个 personal 组
        // 合并成一个扁平网格时，同名技能仍能有唯一 key。
        harness,
      })),
    };
  });
}

export function mcpByScopeOf(mcpRows: McpRow[], runtimeTab: RuntimeTab) {
  const ofTab = mcpRows.filter((r) => runtimeTab === 'all' || r.harness === runtimeTab);
  return {
    project: ofTab.filter((r) => r.scope === 'project'),
    local: ofTab.filter((r) => r.scope === 'local'),
    user: ofTab.filter((r) => r.scope === 'user'),
  };
}

export function skillUpdatesOf(updates: UpdateReport | null, scope: 'project' | 'user'): SkillUpdate[] | undefined {
  return updates?.skills.filter((u) => u.scope === scope);
}

export function mcpUpdatesOf(
  updates: UpdateReport | null,
  runtimeTab: RuntimeTab,
  installCaps: InstallCapabilities | null,
) {
  return updates?.mcp.filter((u) => {
    const h = u.harness;
    if (!h) return false;
    const visible = runtimeTab === 'all' || runtimeTab === h;
    if (!visible) return false;
    const surface = capabilitiesOf('mcp', installCaps).surfaces.find((s) => s.harness === h);
    return !surface || surface.scopes.includes(u.scope) || surface.scopes[0] === u.scope;
  });
}

export function treeAssetsOf(assets: AssetEntry[], runtimeTab: RuntimeTab): AssetEntry[] {
  return assets.filter((a) => runtimeTab === 'all' || a.harness === runtimeTab);
}

export type ScopeCounts = {
  project: number;
  local: number;
  user: number;
};

export function scopeCountsOf({
  groups,
  skills,
  mcp,
}: {
  groups: SkillGroup[];
  skills: SkillRow[];
  mcp: ReturnType<typeof mcpByScopeOf>;
}): ScopeCounts {
  const userSkillCount = groups.reduce((n, g) => n + g.skills.length, 0);
  return {
    project: skills.length + mcp.project.length,
    local: mcp.local.length,
    user: userSkillCount + mcp.user.length,
  };
}

export type CategoryActionProps = {
  onUninstallSkill: (name: string, scope: 'project' | 'user', harness: AssetAgent) => void | Promise<void>;
  onUninstallMcp: (name: string, scope: 'project' | 'user', harness: AssetAgent) => void | Promise<void>;
  onCycleMcpEnable: (name: string, next: EnableOverride, harness: AssetAgent) => void | Promise<void>;
  onCyclePluginState: (
    harness: PluginRuntime,
    key: string,
    scope: ToolScope,
    state: EnableOverride,
  ) => void | Promise<void>;
  onUninstallPlugin: (harness: PluginRuntime, key: string) => void | Promise<void>;
};

export type { AssetAgent };
