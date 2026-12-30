import type {
  AssetAgent,
  AssetScope,
  InstallationRow,
  InstallCapabilities,
  McpServerConfig,
  McpSharedRow,
  ProjectRow,
} from '@/lib/api';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { McpConfigView } from './McpConfigView';

/** MCP 配置视图的反馈动作包装（安装/卸载/手填添加各带按钮反馈与 toast）。 */
export function MarketMcpPanel({
  sharedMcp,
  projects,
  capabilities,
  installIndex,
  onInstallMcp,
  onInstallMcpBatch,
  onUninstallMcp,
  reloadInstallations,
  reloadSharedMcp,
  show,
  fb,
  t,
}: {
  sharedMcp: McpSharedRow[];
  projects: ProjectRow[];
  capabilities: InstallCapabilities | null;
  installIndex: Map<string, InstallationRow[]>;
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
  onUninstallMcp: (
    name: string,
    scope: AssetScope,
    agent: AssetAgent,
    target: ProjectRow | null,
  ) => void | Promise<void>;
  reloadInstallations: () => void;
  reloadSharedMcp: () => void;
  show: (tone: 'success' | 'error' | 'info', message: string) => void;
  fb: ActionFeedback;
  t: ReturnType<typeof import('@/i18n/I18nProvider').useT>;
}) {
  return (
    <McpConfigView
      shared={sharedMcp}
      projects={projects}
      capabilities={capabilities}
      installIndex={installIndex}
      onInstall={(name, config, scope, agent, project) =>
        void fb.run(
          'mkt-mcp-shared-install',
          async () => {
            await onInstallMcp(name, config, scope, agent, project);
            reloadInstallations();
            reloadSharedMcp();
            show('success', t('library.installedOk', { name }));
          },
          { fail: (e) => t('errors.installFailed', { error: errorText(e) }) },
        )
      }
      onUninstall={(name, scope, agent, project) =>
        void fb.run(
          'mkt-mcp-shared-install',
          async () => {
            await onUninstallMcp(name, scope, agent, project);
            reloadInstallations();
            reloadSharedMcp();
            show('success', t('skillGrid.uninstalled', { name }));
          },
          { fail: (e) => t('errors.uninstallFailed', { error: errorText(e) }) },
        )
      }
      onManualAdd={(name, config, scope, agent, project) =>
        void fb.run(
          'mkt-mcp-manual',
          async () => {
            await onInstallMcp(name, config, scope, agent, project);
            reloadInstallations();
            reloadSharedMcp();
            show('success', t('library.installedOk', { name }));
          },
          { fail: (e) => t('errors.mcpInstallFailed', { error: errorText(e) }) },
        )
      }
      onManualAddBatch={(servers, scope, agent, project) =>
        void fb.run(
          'mkt-mcp-manual',
          async () => {
            await onInstallMcpBatch(servers, scope, agent, project);
            reloadInstallations();
            reloadSharedMcp();
            const names = Object.keys(servers);
            show(
              'success',
              names.length === 1
                ? t('library.installedOk', { name: names[0]! })
                : t('library.mcpBatchInstalled', { n: names.length }),
            );
          },
          { fail: (e) => t('errors.mcpInstallFailed', { error: errorText(e) }) },
        )
      }
    />
  );
}
