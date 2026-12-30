import { useState } from 'react';
import type {
  AssetAgent,
  AssetScope,
  InstallationRow,
  InstallCapabilities,
  McpServerConfig,
  McpSharedRow,
  ProjectRow,
} from '@/lib/api';
import { api } from '@/lib/api';
import { copyText } from '@/lib/clipboard';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { capabilitiesOf } from '@/lib/install-capabilities';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { ChevronDown, ChevronRight, Server } from 'lucide-react';
import { InstallLevelSlider } from './InstallLevelSlider';
import { McpConfigEditor } from './McpConfigEditor';
import { McpForm, type McpFormInitial } from './McpForm';
import { McpTestResultView, type McpTestState } from './McpTestResult';

/** MCP 配置视图：聚合托管项目实配清单（折叠行：分段控制器 + 展开编辑）+ 手动添加。 */
export function McpConfigView({
  shared,
  projects,
  capabilities,
  installIndex,
  onInstall,
  onUninstall,
  onManualAdd,
  onManualAddBatch,
}: {
  shared: McpSharedRow[];
  projects: ProjectRow[];
  capabilities: InstallCapabilities | null;
  installIndex: Map<string, InstallationRow[]>;
  onInstall: (
    name: string,
    config: McpServerConfig,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
  onUninstall: (
    name: string,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
  onManualAdd: (
    name: string,
    config: McpServerConfig,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
  onManualAddBatch: (
    servers: Record<string, McpServerConfig>,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
}) {
  const t = useT();
  const [formOpen, setFormOpen] = useState(false);
  const [formNonce, setFormNonce] = useState(0);
  const [prefill, setPrefill] = useState<McpFormInitial | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  return (
    <div className="space-y-2">
      {/* 手动添加（折叠条）：添加时选项目或全局 */}
      <div className="rounded-md border border-edge/[0.06] bg-edge/[0.015]">
        <button
          type="button"
          onClick={() => {
            setFormOpen((v) => !v);
            if (!formOpen) {
              setPrefill(null);
              setFormNonce((n) => n + 1);
            }
          }}
          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left"
        >
          {formOpen ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-neutral-600" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-neutral-600" />
          )}
          <Server className="h-3.5 w-3.5 shrink-0 text-blue-400" />
          <span className="text-xs font-medium text-neutral-200">{t('market.addMcp')}</span>
        </button>
        {formOpen && (
          <div className="border-t border-edge/[0.06] px-3 py-2">
            <McpForm
              key={formNonce}
              projects={projects}
              capabilities={capabilities}
              shared={shared}
              initial={prefill ?? undefined}
              onInstall={(name, config, scope, agent, project) => {
                onManualAdd(name, config, scope, agent, project);
              }}
              onInstallBatch={(servers, scope, agent, project) => {
                onManualAddBatch(servers, scope, agent, project);
              }}
            />
          </div>
        )}
      </div>

      {/* 聚合清单：一行一个 server（harness×名去重），折叠行 */}
      {shared.length === 0 ? (
        <p className="rounded-md border border-dashed border-edge/[0.06] p-3 text-xs text-neutral-600">
          {t('market.mcpConfigEmpty')}
        </p>
      ) : (
        shared.map((s) => {
          const key = `${s.harness}:${s.name}`;
          const installedRows = (installIndex.get(`mcp\0${s.name}`) ?? []).filter(
            (r) => r.harness === s.harness,
          );
          return (
            <McpConfigRow
              key={key}
              shared={s}
              projects={projects}
              capabilities={capabilities}
              installedRows={installedRows}
              expanded={expandedKey === key}
              onToggle={() => setExpandedKey((prev) => (prev === key ? null : key))}
              onInstall={onInstall}
              onUninstall={onUninstall}
              onCopyAsNew={() => {
                setPrefill({ name: s.name, config: s.config, harness: s.harness });
                setFormNonce((n) => n + 1);
                setFormOpen(true);
              }}
            />
          );
        })
      )}
    </div>
  );
}

/** MCP 配置单行：头行（名 + harness + 来源项目徽标 + 已装 N 处）+ 展开
 *  体（每项目分段控制器安装 + 配置编辑 JSON/表单双视图）。 */
function McpConfigRow({
  shared,
  projects,
  capabilities,
  installedRows,
  expanded,
  onToggle,
  onInstall,
  onUninstall,
  onCopyAsNew,
}: {
  shared: McpSharedRow;
  projects: ProjectRow[];
  capabilities: InstallCapabilities | null;
  installedRows: InstallationRow[];
  expanded: boolean;
  onToggle: () => void;
  onInstall: (
    name: string,
    config: McpServerConfig,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
  onUninstall: (
    name: string,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
  onCopyAsNew: () => void;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const { show } = useToast();
  const [testing, setTesting] = useState(false);
  const [testState, setTestState] = useState<McpTestState | null>(null);
  const surfaces = capabilitiesOf('mcp', capabilities).surfaces;
  const harnessOptions = surfaces.map((s) => s.harness);
  /** 安装目标 harness（默认 = 来源实配的 harness；可切到其他 harness 装同款配置）。 */
  const [agent, setAgent] = useState<AssetAgent>(shared.harness);
  const agentInstalledRows = installedRows.filter((r) => r.harness === agent);
  const agentScopes = surfaces.find((s) => s.harness === agent)?.scopes ?? [];
  return (
    <div className="rounded-md border border-edge/[0.06] bg-edge/[0.015]">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex cursor-pointer select-none items-center gap-2 rounded px-2 py-1.5 max-lg:flex-wrap"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-neutral-600" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-neutral-600" />
        )}
        <Server className="h-3.5 w-3.5 shrink-0 text-blue-400" />
        <Tooltip label={shared.name} side="top" className="min-w-0">
          <span className="min-w-0 truncate text-xs font-medium text-neutral-200">
            {shared.name}
          </span>
        </Tooltip>
        <Badge className="shrink-0 bg-blue-900/40 text-blue-300">{t('toolkit.kind.mcp')}</Badge>
        {/* harness 切换 tab：安装目标 harness（来源实配的 harness 高亮起点） */}
        <span
          role="radiogroup"
          aria-label="harness"
          className="shrink-0 inline-flex items-center rounded bg-neutral-900 p-0.5"
          onClick={(e) => e.stopPropagation()}
        >
          {harnessOptions.map((h) => (
            <button
              key={h}
              type="button"
              role="radio"
              aria-checked={agent === h}
              onClick={() => setAgent(h)}
              className={cn(
                'rounded px-1.5 py-0.5 text-10',
                agent === h ? 'bg-neutral-700 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {catalog.labelOf(h)}
            </button>
          ))}
        </span>
        <Tooltip
          label={`${t('market.sharedFrom')}: ${shared.sourceProjectName}${shared.alsoIn.length > 0 ? ` · ${shared.alsoIn.map((a) => a.projectName).join(', ')}` : ''}`}
          side="top"
          className="shrink-0"
        >
          <span className="rounded bg-blue-900/30 px-1.5 py-0.5 text-10 text-blue-300">
            {t('market.sharedBadge')} · {shared.sourceProjectName}
            {shared.alsoIn.length > 0 && ` +${shared.alsoIn.length}`}
          </span>
        </Tooltip>
        {agentInstalledRows.length > 0 && (
          <span className="ml-auto shrink-0 rounded bg-emerald-900/40 px-1.5 py-0.5 text-10 text-emerald-300">
            {t('market.installedCount', { n: agentInstalledRows.length })}
          </span>
        )}
      </div>
      {expanded && (
        <div className="space-y-2 border-t border-edge/[0.06] px-3 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={testing}
              onClick={() => {
                setTesting(true);
                setTestState({ status: 'loading' });
                void api
                  .mcpTest(shared.name, shared.config)
                  .then((res) =>
                    setTestState(
                      res.ok
                        ? {
                            status: 'ok',
                            toolCount: res.toolCount ?? 0,
                            toolNames: res.toolNames ?? [],
                            durationMs: res.durationMs ?? 0,
                          }
                        : { status: 'error', error: res.error ?? 'Unknown error' },
                    ),
                  )
                  .catch((e: unknown) => setTestState({ status: 'error', error: errorText(e) }))
                  .finally(() => setTesting(false));
              }}
              className="rounded border border-edge/[0.14] px-2 py-0.5 text-11 text-neutral-200 hover:bg-edge/[0.06] disabled:opacity-40"
            >
              {testing ? t('market.mcpTesting') : t('market.mcpTest')}
            </button>
            <button
              type="button"
              onClick={() => {
                void copyText(JSON.stringify(shared.config, null, 2)).then((ok) =>
                  show(ok ? 'success' : 'error', ok ? t('market.mcpCopiedJson') : t('common.copyFailed')),
                );
              }}
              className="rounded border border-edge/[0.14] px-2 py-0.5 text-11 text-neutral-200 hover:bg-edge/[0.06]"
            >
              {t('market.mcpCopyJson')}
            </button>
            <button
              type="button"
              onClick={onCopyAsNew}
              className="rounded border border-edge/[0.14] px-2 py-0.5 text-11 text-neutral-200 hover:bg-edge/[0.06]"
            >
              {t('market.mcpCopyAsNew')}
            </button>
            {testState && <McpTestResultView state={testState} />}
          </div>
          <McpConfigEditor config={shared.config} />
          <div className="rounded bg-neutral-950/60 p-2">
            <p className="mb-1.5 text-11 text-neutral-500">
              {t('market.installTo')}
              <span className="ml-1 text-10 text-neutral-600">
                ({t('market.installToHarness', { harness: catalog.labelOf(agent) })})
              </span>
            </p>
            <div className="space-y-1">
              {projects.map((p) => {
                const installed = agentInstalledRows.some((r) => r.projectId === p.id);
                return (
                  <InstallLevelSlider
                    key={p.id}
                    name={p.name}
                    nameTip={p.path}
                    agent={agent}
                    agentScopes={agentScopes}
                    currentLevel={installed ? 'project' : 'uninstalled'}
                    onChange={(level, scope) => {
                      if (level === 'uninstalled' && scope) {
                        onUninstall(shared.name, scope, agent, p);
                      } else if (scope) {
                        onInstall(shared.name, shared.config, scope, agent, p);
                      }
                    }}
                    loading={false}
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
