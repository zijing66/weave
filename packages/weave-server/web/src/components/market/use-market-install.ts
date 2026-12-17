import {
  type AssetAgent,
  type AssetScope,
  type FileAssetTemplate,
  type InstallationRow,
  type MarketPluginAsset,
  type McpServerConfig,
  type ProjectRow,
  type SkillAsset,
} from '@/lib/api';
import { installationKeyOfRow, type MarketRow } from '@/lib/market-rows';

export interface MarketInstallHandlers {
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
  onInstallFileAsset: (
    file: FileAssetTemplate,
    scope: AssetScope,
    harness: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  onInstallPlugin: (plugin: MarketPluginAsset, target: ProjectRow) => void | Promise<void>;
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
  onUninstallPlugin: (plugin: MarketPluginAsset, target: ProjectRow) => void | Promise<void>;
}

/** 行安装/卸载动作分派（按 kind 走注入的 handler，装完刷位置快照）。 */
export function useMarketInstall({
  projects,
  installIndex,
  handlers,
  reloadInstallations,
  t,
}: {
  projects: ProjectRow[];
  installIndex: Map<string, InstallationRow[]>;
  handlers: MarketInstallHandlers;
  reloadInstallations: () => void;
  t: ReturnType<typeof import('@/i18n/I18nProvider').useT>;
}) {
  const installedCountOf = (row: MarketRow): number =>
    installIndex.get(installationKeyOfRow(row))?.length ?? 0;

  const runInstall = async (
    row: MarketRow,
    target: { scope: AssetScope; projectId: number | null; agent?: AssetAgent },
  ): Promise<void> => {
    const project = target.projectId !== null ? projects.find((p) => p.id === target.projectId) ?? null : null;
    const requireAgent = (): AssetAgent => {
      if (!target.agent) throw new Error(t('capability.reason.harnessUnsupported'));
      return target.agent;
    };
    if (row.skill) {
      await handlers.onInstallSkill(row.skill, target.scope, requireAgent(), project);
    } else if (row.shared) {
      await handlers.onInstallMcp(row.name, row.shared.config, target.scope, row.shared.harness, project);
    } else if (row.mcp) {
      await handlers.onInstallMcp(
        row.name,
        { command: row.mcp.command, ...(row.mcp.args && { args: row.mcp.args }), ...(row.mcp.env && { env: row.mcp.env }) },
        target.scope,
        requireAgent(),
        project,
      );
    } else if (row.file) {
      await handlers.onInstallFileAsset(row.file, target.scope, requireAgent(), project);
    } else if (row.plugin) {
      if (!project) throw new Error(t('market.pluginProjectOnly'));
      await handlers.onInstallPlugin(row.plugin, project);
    }
    reloadInstallations();
  };

  /** 行卸载动作（胶囊切换的「灭」向）：plugin 走 toolkit 卸载，其余按 kind 走 uninstall API。 */
  const runUninstall = async (
    row: MarketRow,
    target: { scope: AssetScope; projectId: number | null; agent?: AssetAgent },
  ): Promise<void> => {
    const project = target.projectId !== null ? projects.find((p) => p.id === target.projectId) ?? null : null;
    const requireAgent = (): AssetAgent => {
      if (!target.agent) throw new Error(t('capability.reason.harnessUnsupported'));
      return target.agent;
    };
    if (row.plugin) {
      if (!project) throw new Error(t('market.pluginProjectOnly'));
      await handlers.onUninstallPlugin(row.plugin, project);
    } else if (row.shared) {
      await handlers.onUninstallMcp(row.name, target.scope, row.shared.harness, project);
    } else if (row.skill) {
      await handlers.onUninstallSkill(row.name, target.scope, requireAgent(), project);
    } else if (row.mcp) {
      await handlers.onUninstallMcp(row.name, target.scope, requireAgent(), project);
    } else if (row.file) {
      await handlers.onUninstallFileAsset(row.file, target.scope, requireAgent(), project);
    }
    reloadInstallations();
  };

  return { installedCountOf, runInstall, runUninstall };
}
