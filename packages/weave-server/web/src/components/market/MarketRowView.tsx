import type { ReactNode } from 'react';
import type {
  AssetAgent,
  AssetScope,
  InstallationRow,
  InstallCapabilities,
  ProjectRow,
} from '@/lib/api';
import type { ActionState } from '@/lib/feedback-core';
import type { MarketRow } from '@/lib/market-rows';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { KIND_KEY, KIND_STYLES } from '@/components/ToolkitSection';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode,
  Globe,
  Package,
  Puzzle,
  Server,
} from 'lucide-react';
import { InstallTargetPicker } from './InstallTargetPicker';

/** 非插件行的 kind 徽标色（与 ToolkitSection 的 KIND_STYLES 同语言；
 *  plugin 行的徽标是包内 kind（skill/rule/mod…），另一轴，走 KIND_STYLES）。 */
const MARKET_KIND_STYLES: Record<MarketRow['kind'], string> = {
  skill: 'bg-emerald-900/40 text-emerald-300',
  mcp: 'bg-blue-900/40 text-blue-300',
  plugin: 'bg-violet-900/40 text-violet-300',
  command: 'bg-neutral-800 text-neutral-300',
  agent: 'bg-neutral-800 text-neutral-300',
  workflow: 'bg-neutral-800 text-neutral-300',
  rule: 'bg-amber-900/40 text-amber-300',
  'output-style': 'bg-neutral-800 text-neutral-300',
};

/** 非插件行的 kind → 词条（skill/rule 复用既有键，其余为市场行补的键）。 */
const MARKET_KIND_KEY: Record<MarketRow['kind'], MessageKey> = {
  skill: 'toolkit.kind.skill',
  mcp: 'toolkit.kind.mcp',
  plugin: 'toolkit.kind.plugin',
  command: 'toolkit.kind.command',
  agent: 'toolkit.kind.agent',
  workflow: 'toolkit.kind.workflow',
  rule: 'toolkit.kind.rule',
  'output-style': 'toolkit.kind.output-style',
};

/** 行图标：kind → lucide 图标。 */
function iconOfKind(kind: MarketRow['kind']): ReactNode {
  const cls = 'h-3.5 w-3.5 shrink-0';
  switch (kind) {
    case 'skill':
      return <FileCode className={cn(cls, 'text-emerald-400')} />;
    case 'mcp':
      return <Server className={cn(cls, 'text-blue-400')} />;
    case 'plugin':
      return <Puzzle className={cn(cls, 'text-violet-400')} />;
    default:
      return <FileCode className={cn(cls, 'text-blue-400')} />;
  }
}

/** 单行资产 + 展开详情（目标选择器 + 安装）+ 位置弹层。 */
export function MarketRowView({
  row,
  bulkMode,
  bulkChecked,
  onBulkToggle,
  expanded,
  installedCount,
  locations,
  installedRows,
  capabilities,
  projects,
  onToggle,
  onOpenLocations,
  onJumpToProject,
  onInstall,
  onUninstall,
  installState,
  onView,
}: {
  row: MarketRow;
  bulkMode: boolean;
  bulkChecked: boolean;
  onBulkToggle: () => void;
  expanded: boolean;
  installedCount: number;
  /** 非空 = 位置弹层打开，内容 = 该键的位置行。 */
  locations: InstallationRow[] | null;
  /** 该资源当前全部已装位置行（胶囊点亮与卸载的数据面）。 */
  installedRows: InstallationRow[];
  capabilities: InstallCapabilities | null;
  projects: ProjectRow[];
  onToggle: () => void;
  onOpenLocations: () => void;
  onJumpToProject: (projectId: number | null) => void;
  onInstall: (target: { scope: AssetScope; projectId: number | null; agent: AssetAgent }) => void;
  onUninstall: (target: { scope: AssetScope; projectId: number | null; agent: AssetAgent }) => void;
  installState: ActionState;
  /** 打开详情查看器（skill/插件包行才有；null = 该行类型不可看）。 */
  onView: (() => void) | null;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const plugin = row.plugin;
  return (
    <div className="mb-1 rounded-md border border-edge/[0.06] bg-edge/[0.015]">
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
        className="flex cursor-pointer select-none items-center gap-2 rounded px-2 py-1.5 focus:outline-none focus-visible:ring-1 focus-visible:ring-edge/20 max-lg:flex-wrap"
      >
        {bulkMode && (
          <input
            type="checkbox"
            checked={bulkChecked}
            onClick={(e) => e.stopPropagation()}
            onChange={onBulkToggle}
            className="h-3 w-3 shrink-0 accent-emerald-500"
          />
        )}
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-neutral-600" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-neutral-600" />
        )}
        {iconOfKind(row.kind)}
        <Tooltip label={row.name} side="top" className="min-w-0">
          <span className="min-w-0 truncate text-xs font-medium text-neutral-200">
            {row.name}
          </span>
        </Tooltip>
        {plugin && <span className="shrink-0 font-mono text-10 text-neutral-500">v{plugin.version}</span>}
        {plugin ? (
          <Badge className={cn('shrink-0', KIND_STYLES[plugin.kind])}>
            {t(KIND_KEY[plugin.kind])}
          </Badge>
        ) : (
          <Badge className={cn('shrink-0', MARKET_KIND_STYLES[row.kind])}>
            {t(MARKET_KIND_KEY[row.kind])}
          </Badge>
        )}
        {row.shared && (
          <Tooltip
            label={`${t('market.sharedFrom')}: ${row.shared.sourceProjectName}`}
            side="top"
            className="shrink-0"
          >
            <span className="rounded bg-blue-900/30 px-1.5 py-0.5 text-10 text-blue-300">
              {t('market.sharedBadge')} · {row.shared.sourceProjectName}
            </span>
          </Tooltip>
        )}
        {plugin?.targets && plugin.targets.length > 0 && (
          <span className="shrink-0 text-10 text-neutral-600">
            {plugin.targets.map((h) => catalog.labelOf(h)).join('+')}
          </span>
        )}
        {onView && (
          <Tooltip label={t('market.viewDetail')} side="top" className="shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onView();
              }}
              className="rounded p-0.5 text-neutral-500 hover:bg-neutral-800 hover:text-blue-400 [&_svg]:pointer-events-none"
            >
              <Eye className="h-3 w-3" />
            </button>
          </Tooltip>
        )}
        {installedCount > 0 && (
          <Tooltip label={t('market.installedLocations')} side="top" className="ml-auto shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenLocations();
              }}
              className="rounded bg-emerald-900/40 px-1.5 py-0.5 text-10 text-emerald-300 hover:bg-emerald-900/60"
            >
              {t('market.installedCount', { n: installedCount })}
            </button>
          </Tooltip>
        )}
      </div>
      {(row.skill?.description ?? row.plugin?.description) && (
        <Tooltip
          label={row.skill?.description ?? row.plugin?.description ?? ''}
          side="top"
          className="w-full min-w-0"
        >
          <p className="block w-full truncate px-2 pb-1.5 pt-0.5 text-11 text-neutral-500">
            {row.skill?.description ?? row.plugin?.description}
          </p>
        </Tooltip>
      )}

      {/* 位置弹层：每行可点 → 跳该项目/全局的资源管理 */}
      {locations !== null && (
        <div className="space-y-0.5 border-t border-edge/[0.06] px-3 py-1.5">
          <p className="text-10 font-semibold uppercase text-neutral-500">
            {t('market.installedLocations')}
          </p>
          {locations.map((loc, i) => (
            <button
              key={i}
              type="button"
              onClick={() => onJumpToProject(loc.projectId)}
              className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-11 text-neutral-300 hover:bg-neutral-800"
            >
              {loc.projectId === null ? (
                <Globe className="h-3 w-3 shrink-0 text-emerald-400" />
              ) : (
                <Package className="h-3 w-3 shrink-0 text-blue-400" />
              )}
              <span className="min-w-0 truncate">
                {loc.projectId === null ? t('market.locationGlobal') : loc.projectName}
              </span>
              <Badge variant="skill" className="shrink-0">
                {loc.scope === 'user' ? t('library.scopeGlobal') : t('library.scopeProject')}
              </Badge>
              <span className="ml-auto shrink-0 text-10 text-neutral-500">
                {catalog.labelOf(loc.harness)}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* 展开体：描述 → 成分 → 包内 skills → 目标选择器 + 安装 */}
      {expanded && (
        <div className="space-y-2 border-t border-edge/[0.06] px-3 py-2">
          {plugin?.description && (
            <Tooltip label={plugin.description} side="top" className="w-fit max-w-full">
              <p className="truncate text-11 text-neutral-500">{plugin.description}</p>
            </Tooltip>
          )}
          {plugin && plugin.components.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {plugin.components.map((c) => (
                <Badge key={c} variant="other" className="px-1 text-10">
                  {c}
                </Badge>
              ))}
            </div>
          )}
          {plugin && plugin.skills.length > 0 && (
            <div>
              <Tooltip label={t('library.pluginSkillsFollowTip')} side="top" className="w-fit">
                <p className="mb-0.5 text-10 text-neutral-600">
                  {t('library.pluginSkillsLabel')}
                </p>
              </Tooltip>
              <div className="flex flex-wrap gap-1">
                {plugin.skills.map((sname) => (
                  <Badge key={sname} variant="skill" className="px-1.5 text-10">
                    {sname}
                  </Badge>
                ))}
              </div>
            </div>
          )}
          <InstallTargetPicker
            row={row}
            capabilities={capabilities}
            projects={projects}
            installedRows={installedRows}
            onInstall={onInstall}
            onUninstall={onUninstall}
            installState={installState}
          />
        </div>
      )}
    </div>
  );
}
