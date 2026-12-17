import { useState } from 'react';
import type {
  AssetAgent,
  AssetScope,
  InstallationRow,
  InstallCapabilities,
  ProjectRow,
} from '@/lib/api';
import type { ActionState } from '@/lib/feedback-core';
import type { MarketRow } from '@/lib/market-rows';
import { capabilitiesOf } from '@/lib/install-capabilities';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Download } from 'lucide-react';
import { InstallLevelSlider, type InstallLevel } from './InstallLevelSlider';

/** 安装目标选择器：落点行 × 四档滑条（未装→local→project→user），切换二次确认。 */
export function InstallTargetPicker({
  row,
  capabilities,
  projects,
  installedRows,
  onInstall,
  onUninstall,
  installState,
}: {
  row: MarketRow;
  capabilities: InstallCapabilities | null;
  projects: ProjectRow[];
  /** 该资源当前全部已装位置行（含全局），滑条当前档与卸载载荷的数据面。 */
  installedRows: InstallationRow[];
  onInstall: (target: { scope: AssetScope; projectId: number | null; agent: AssetAgent }) => void;
  onUninstall: (target: { scope: AssetScope; projectId: number | null; agent: AssetAgent }) => void;
  installState: ActionState;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const isPlugin = row.kind === 'plugin';
  const category = row.kind === 'plugin' ? 'skill' : row.kind;
  const attrs = capabilitiesOf(category, capabilities);
  const surfaces = attrs.surfaces;
  /** 共享行 harness 固定（来源实配的 harness）；其余行可切 harness。 */
  const sharedHarness = row.shared?.harness;
  const [agent, setAgent] = useState<AssetAgent | undefined>(
    sharedHarness ?? row.plugin?.targets[0] ?? surfaces[0]?.harness,
  );
  const activeAgent = sharedHarness ?? agent;
  const agentScopes = activeAgent
    ? (surfaces.find((s) => s.harness === activeAgent)?.scopes ?? [])
    : [];

  const handleChange = (
    projectId: number | null,
    level: InstallLevel,
    scope: AssetScope | null,
  ): void => {
    if (!activeAgent) return;
    if (level === 'uninstalled' && scope) {
      onUninstall({ scope, projectId, agent: activeAgent });
    } else if (scope) {
      onInstall({ scope, projectId, agent: activeAgent });
    }
  };

  const loading = installState === 'loading';
  const showGlobal = !isPlugin && agentScopes.includes('user');
  const anySlider = projects.length > 0 || showGlobal;

  if (!activeAgent) {
    return (
      <div className="space-y-1.5 rounded bg-neutral-950/60 p-2">
        <p className="text-11 text-neutral-600">{t('capability.reason.harnessUnsupported')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-1.5 rounded bg-neutral-950/60 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0 text-11 text-neutral-500">{t('market.installTo')}</span>
        {/* harness 切换（skill/mcp；共享行 harness 固定） */}
        {!isPlugin && !sharedHarness && surfaces.length > 1 && (
          <div className="flex shrink-0 items-center rounded bg-neutral-900 p-0.5">
            {surfaces.map((s) => (
              <button
                key={s.harness}
                type="button"
                onClick={() => setAgent(s.harness)}
                className={cn(
                  'rounded px-2 py-0.5 text-11',
                  agent === s.harness ? 'bg-neutral-700 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
                )}
              >
                {catalog.labelOf(s.harness)}
              </button>
            ))}
          </div>
        )}
        <span className="text-10 text-neutral-600">
          {isPlugin ? t('market.pluginProjectOnly') : t('market.sliderTip')}
        </span>
      </div>
      {!anySlider && <p className="text-11 text-neutral-600">{t('market.chooseProjectCapsule')}</p>}
      {anySlider && (
        <div className="space-y-1">
          {/* 全局（user 档）行：与「已装 N 处」同账——徽标把 user 档计进去，
              这里就得有对应的行可看可卸，否则数目对不上。 */}
          {showGlobal && (
            <InstallLevelSlider
              name={t('market.locationGlobal')}
              agent={activeAgent}
              agentScopes={agentScopes}
              currentLevel={installedRows.some((r) => r.projectId === null && r.harness === activeAgent) ? 'user' : 'uninstalled'}
              onChange={(level, scope) => handleChange(null, level, scope)}
              loading={loading}
            />
          )}
          {projects.map((p) => {
            const installed = installedRows.some((r) => r.projectId === p.id && r.harness === activeAgent);
            return (
              <InstallLevelSlider
                key={p.id}
                name={p.name}
                nameTip={p.path}
                agent={activeAgent}
                agentScopes={agentScopes}
                currentLevel={installed ? 'project' : 'uninstalled'}
                onChange={(level, scope) => handleChange(p.id, level, scope)}
                loading={loading}
              />
            );
          })}
        </div>
      )}
      {loading && (
        <div className="flex items-center">
          <FeedbackIcon
            state={installState}
            className="h-3 w-3"
            icon={<Download className="h-3 w-3" />}
          />
          <span className="ml-1 text-11 text-neutral-400">{t('library.installing')}</span>
        </div>
      )}
    </div>
  );
}
