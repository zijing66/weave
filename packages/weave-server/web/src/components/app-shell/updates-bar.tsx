import { useEffect, useMemo, useState } from 'react';
import type { AssetAgent, AssetScope, ProjectRow, UpdateReport } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { errorText } from '@/lib/action-feedback';
import type { MessageKey } from '@/i18n/dict';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { AgentBadge } from '@/components/AgentBadge';
import { cn } from '@/lib/utils';
import { ChevronDown } from 'lucide-react';

/** 「n 个更新」展开面的一行。 */
interface UpdateRow {
  kind: MessageKey;
  name: string;
  scope: AssetScope | null;
  harness?: AssetAgent;
  note: string | null;
}
const UPDATE_SCOPE_KEY = { project: 'skillGrid.scopeProject', local: 'skillGrid.scopeLocal', user: 'skillGrid.scopeUser' } as const;

/**
 * 顶栏更新域：更新标签 + 展开明细、全部同步、needsInit / initVersionBehind 自愈
 * 按钮。更新明细与 available 同一口径（可代写的过期项），逐项一句话。
 */
export function UpdatesBar({
  updates,
  globalMode,
  selected,
  fb,
  handleSyncAll,
  runInitWithFeedback,
}: {
  updates: UpdateReport | null;
  globalMode: boolean;
  selected: ProjectRow | null;
  fb: ActionFeedback;
  handleSyncAll: (target?: ProjectRow) => Promise<{ updated: number }>;
  runInitWithFeedback: (p: ProjectRow) => void;
}) {
  const t = useT();
  const { show } = useToast();
  /** 「n 个更新」标签的展开态：点开看这批更新到底是谁。 */
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [updatesAnchor, setUpdatesAnchor] = useState<HTMLElement | null>(null);

  // 换项目/更新清零时收起，免得展开的面指向别处。
  useEffect(() => setUpdatesOpen(false), [selected?.id, updates]);

  const updateRows = useMemo<UpdateRow[]>(() => {
    if (!updates) return [];
    const missing = updates.missingFiles ?? [];
    const missingSet = new Set(missing);
    return [
      ...(missing.map((name): UpdateRow => ({ kind: 'app.updateKindMissing', name, scope: null, note: null }))),
      ...updates.skills
        .filter((u) => !u.custom && u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindSkill', name: u.name, scope: u.scope, harness: u.harness, note: null })),
      ...updates.mcp
        .filter((u) => !u.custom && u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindMcp', name: u.name, scope: u.scope, harness: u.harness, note: null })),
      ...updates.files
        .filter((u) => !u.custom && u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindFile', name: u.name, scope: u.scope, note: null })),
      ...(updates.pluginTemplates ?? [])
        .filter((u) => u.outdated)
        .map((u): UpdateRow => ({ kind: 'app.updateKindTemplate', name: u.name, scope: null, note: u.pluginId })),
      ...(updates.initFiles ?? [])
        .filter((u) => u.outdated && !missingSet.has(u.relPath))
        .map((u): UpdateRow => ({ kind: 'app.updateKindInit', name: u.relPath, scope: null, note: null })),
      // init 版本滞后：不是可同步项，是「请去终端重跑 weave init」的提醒行。
      ...(updates.initVersionBehind
        ? [{
            kind: 'app.updateKindInitVersion' as MessageKey,
            name: `${updates.initVersion ?? '—'} → ${updates.weaveVersion}`,
            scope: null,
            note: null,
          }]
        : []),
    ];
  }, [updates]);

  if (globalMode) return null;
  return (
    <>
      {updates &&
        (updates.available > 0 ||
          updates.initVersionBehind ||
          updates.needsInit ||
          (updates.missingFiles?.length ?? 0) > 0) && (
        // 窄屏外层 display:contents（无盒子，面板退回按表头定位于整行宽），
        // 桌面才成为定位盒让面板挂在这枚标签上。
        <span className="contents lg:relative lg:inline-block lg:shrink-0">
          <Tooltip label={t('app.updateListTip')} side="top">
            <button
              onClick={(e) => {
                setUpdatesAnchor(e.currentTarget);
                setUpdatesOpen((v) => !v);
              }}
              aria-expanded={updatesOpen}
              className={cn(
                'shrink-0 inline-flex items-center gap-1 rounded-full border border-orange-500/40 bg-orange-900/40 text-orange-300 px-2.5 py-1 text-xs font-medium hover:bg-orange-900/60',
                updatesOpen && 'ring-1 ring-orange-500/50',
              )}
            >
              {updates.available > 0
                ? updates.available === 1
                  ? t('app.updateCountOne')
                  : t('app.updateCount', { n: updates.available })
                : t('app.updateInitLagOnly')}
              <ChevronDown
                className={cn('h-3 w-3 transition-transform', updatesOpen && 'rotate-180')}
              />
            </button>
          </Tooltip>
          {updatesOpen && updatesAnchor && (
            <AnchorPopover
              anchor={updatesAnchor}
              onClose={() => setUpdatesOpen(false)}
              className="w-[min(320px,calc(100vw-16px))] rounded-xl p-0 overflow-hidden"
            >
              <p className="border-b border-edge/[0.06] px-3 py-2 text-11 text-neutral-500">
                {t('app.updateListTitle', { n: updateRows.length })}
              </p>
              <ul className="max-h-[320px] overflow-y-auto py-1">
                {updateRows.map((row) => (
                  <li key={`${row.kind}:${row.name}:${row.harness ?? ''}:${row.scope ?? ''}`} className="flex items-baseline gap-2 px-3 py-1">
                    <span className="shrink-0 rounded bg-neutral-800 px-1.5 py-0.5 text-10 text-neutral-400">
                      {t(row.kind)}
                    </span>
                    {row.harness && <AgentBadge agent={row.harness} />}
                    <span className="min-w-0 flex-1 truncate text-xs text-neutral-200" title={row.name}>
                      {row.name}
                    </span>
                    {row.scope && (
                      <span className="shrink-0 text-10 text-neutral-500">
                        {t(UPDATE_SCOPE_KEY[row.scope])}
                      </span>
                    )}
                    {row.note && (
                      <span className="shrink-0 text-10 text-neutral-500">{row.note}</span>
                    )}
                  </li>
                ))}
              </ul>
            </AnchorPopover>
          )}
        </span>
      )}
      {updates && updates.available > 0 && (
        <Tooltip
          label={`${t('app.syncAllTooltip', { n: updates.available })}\n\n${t('app.scopeCoverageTooltip')}`}
          side="top"
        >
          <button
            onClick={() =>
              void fb.run(
                'sync:all',
                async () => {
                  const { updated } = await handleSyncAll();
                  if (updated > 0) show('success', t('toast.synced', { n: updated }));
                  else show('info', t('toast.nothingToSync'));
                },
                { fail: (e) => t('errors.syncFailed', { error: errorText(e) }) },
              )
            }
            className="shrink-0 inline-flex items-center gap-1 rounded-full border border-blue-500/40 bg-blue-900/40 text-blue-300 px-2.5 py-1 text-xs font-medium hover:bg-blue-900/60"
          >
            <FeedbackIcon state={fb.stateOf('sync:all')} className="h-3 w-3" />
            {t('app.syncAll')}
          </button>
        </Tooltip>
      )}
      {/* 会进 git 的 init 文件漂移 / 关键文件缺失：第二更新入口（点击即重跑
          init，与「全部同步」并列、各管各的——同步不代写 init 生成物）。 */}
      {updates && (updates.needsInit || (updates.missingFiles?.length ?? 0) > 0) && (
        <Tooltip
          label={
            (updates.missingFiles?.length ?? 0) > 0
              ? `${t('project.syncMissingFiles', { files: (updates.missingFiles ?? []).join(', ') })}

${t('project.runInit')}`
              : t('project.needsInitTip')
          }
          side="top"
        >
          <button
            onClick={() => selected && void runInitWithFeedback(selected)}
            className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-900/40 text-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-900/60"
          >
            <FeedbackIcon
              state={fb.stateOf(`init:${selected?.id}`)}
              className="h-3 w-3"
            />
            {t('project.needsInit')}
          </button>
        </Tooltip>
      )}
      {/* init 版本落后于当前 weave（托管块等只在升级后变的内容，漂移检测
          看不见版本差异）：同上，点击即重跑。 */}
      {updates?.initVersionBehind && (
        <Tooltip
          label={`${t('project.initVersionLagDetail', {
            from: updates.initVersion ?? '—',
            to: updates.weaveVersion,
          })}\n\n${t('project.runInit')}`}
          side="top"
        >
          <button
            onClick={() => selected && void runInitWithFeedback(selected)}
            className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-900/40 text-amber-300 px-2.5 py-1 text-xs font-medium hover:bg-amber-900/60"
          >
            <FeedbackIcon
              state={fb.stateOf(`init:${selected?.id}`)}
              className="h-3 w-3"
            />
            {t('project.initVersionLag')}
          </button>
        </Tooltip>
      )}
    </>
  );
}
