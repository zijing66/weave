import type { ReactNode } from 'react';
import {
  EVENT_TYPE_STYLES,
  formatTime,
  parseDetail,
  rawOf,
  summarizeEvent,
} from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { isCompactionEnd } from '@/lib/harness-catalog-core';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { X } from 'lucide-react';
import type { LaidNode } from './layout';
import { ModelTag, StatusDot, tagCls } from './node-atoms';

/** 右上角明细面板内容：按节点 kind 渲染该节点的完整信息。 */
function NodeDetail({
  n,
  runningGroups,
}: {
  n: LaidNode;
  runningGroups: ReadonlySet<string>;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const row = (label: string, value: ReactNode): ReactNode => (
    <p className="flex gap-2">
      <span className="shrink-0 text-neutral-500">{label}</span>
      <span className="min-w-0 break-all text-neutral-300">{value}</span>
    </p>
  );
  const json = (value: unknown): string =>
    value == null ? '—' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (n.kind === 'group' && n.group) {
    const g = n.group;
    return (
      <>
        <p className="whitespace-pre-wrap break-all text-neutral-100">
          {g.prompt ?? t('hooks.mindmap.preSession')}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {g.open &&
            (runningGroups.has(g.id) ? (
              <span className="rounded bg-emerald-900/40 px-1 text-10 text-emerald-300">
                {t('hooks.mindmap.runningTag')}
              </span>
            ) : (
              <span className="rounded bg-red-900/40 px-1 text-10 text-red-300">
                {t('hooks.mindmap.openTag')}
              </span>
            ))}
          {g.subagentStops > 0 && (
            <span className="rounded bg-orange-900/40 px-1 text-10 text-orange-300">
              {t('hooks.mindmap.subagentCount', { n: g.subagentStops })}
            </span>
          )}
          {g.agentsDispatched > 0 && (
            <span className="rounded bg-fuchsia-900/40 px-1 text-10 text-fuchsia-300">
              {t('hooks.mindmap.agentDispatched', { n: g.agentsDispatched })}
            </span>
          )}
          {n.model && <ModelTag model={n.model} />}
        </div>
        {row(t('tasks.events', { n: g.events.length }), '')}
        {row(t('tasks.groupDispatches', { n: g.dispatches.length }), '')}
      </>
    );
  }
  if (n.kind === 'subagent' && !n.event) {
    // 占位子节点明细：派发证据（agentId/model）+ 执行状态
    return (
      <>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={tagCls('border border-orange-700/50 bg-orange-950/60 text-orange-300')}
          >
            subagent
          </span>
          {n.agentId && (
            <span className="text-neutral-500">agent …{n.agentId.slice(-8)}</span>
          )}
          {n.model && <ModelTag model={n.model} />}
          {n.agentRunning && (
            <span className={tagCls('bg-amber-900/50 text-amber-300')}>
              {t('hooks.mindmap.agentRunning')}
            </span>
          )}
        </div>
        <p className="text-neutral-400">{t('hooks.mindmap.agentPending')}</p>
      </>
    );
  }
  if (
    (n.kind === 'event' || n.kind === 'subagent' || n.kind === 'notification') &&
    n.event
  ) {
    const e = n.event;
    const d = parseDetail(e.payload);
    return (
      <>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={tagCls(EVENT_TYPE_STYLES[e.eventType] ?? 'bg-neutral-800 text-neutral-300')}
          >
            {e.eventType}
          </span>
          {isCompactionEnd(catalog.get(e.source)?.compaction, e.eventType, rawOf(e).source) && (
            <span className={tagCls('bg-amber-900/40 text-amber-300')}>
              {t('hooks.mindmap.compactTag')}
            </span>
          )}
          {n.agentId && (
            <span className={tagCls('border border-orange-700/50 bg-orange-950/60 text-orange-300')}>
              agent …{n.agentId.slice(-8)}
            </span>
          )}
          {n.model && <ModelTag model={n.model} />}
          {n.agentRunning && (
            <span className={tagCls('bg-amber-900/50 text-amber-300')}>
              {t('hooks.mindmap.agentRunning')}
            </span>
          )}
          <span className="text-neutral-500">{formatTime(e.createdAt)}</span>
        </div>
        {/* 只给语义信息（prompt/tool/结束消息…），不展示 cwd/transcript 日志路径 */}
        <p className="whitespace-pre-wrap break-all text-neutral-100">{summarizeEvent(e)}</p>
        {d.toolInput != null && (
          <div>
            <p className="text-9 uppercase tracking-wide text-neutral-600">input</p>
            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-neutral-400">
              {json(d.toolInput)}
            </pre>
          </div>
        )}
        {d.toolResponse != null && (
          <div>
            <p className="text-9 uppercase tracking-wide text-neutral-600">response</p>
            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-neutral-400">
              {json(d.toolResponse)}
            </pre>
          </div>
        )}
      </>
    );
  }
  if (n.kind === 'cluster' && n.clusterEvents) {
    const evs = n.clusterEvents;
    const counts = new Map<string, number>();
    for (const e of evs) {
      const name = parseDetail(e.payload).toolName ?? e.eventType;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return (
      <>
        <div className="flex flex-wrap gap-1.5">
          {[...counts.entries()].map(([name, c]) => (
            <span key={name} className="rounded bg-amber-900/40 px-1 text-10 text-amber-300">
              {name} ×{c}
            </span>
          ))}
        </div>
        <p className="text-neutral-500">
          {formatTime(evs[0]!.createdAt)} → {formatTime(evs[evs.length - 1]!.createdAt)}
        </p>
        <ul className="space-y-1">
          {evs.map((e) => (
            <Tooltip key={e.id} label={summarizeEvent(e)} className="block min-w-0">
              <li className="truncate text-neutral-300">
                <span className="text-neutral-600">{formatTime(e.createdAt)}</span>{' '}
                {summarizeEvent(e) || e.eventType}
              </li>
            </Tooltip>
          ))}
        </ul>
      </>
    );
  }
  if (n.kind === 'dispatch' && n.dispatch) {
    const d = n.dispatch;
    return (
      <>
        <div className="flex items-center gap-2">
          <StatusDot status={d.status} />
          <span className="text-neutral-500">{formatTime(d.startedAt)}</span>
          {d.finishedAt && (
            <span className="text-neutral-600">→ {formatTime(d.finishedAt)}</span>
          )}
        </div>
        {row('rule', n.ruleName ?? d.ruleId)}
        <p className="whitespace-pre-wrap break-all text-neutral-100">{d.prompt}</p>
        {d.output && (
          <div>
            <p className="text-9 uppercase tracking-wide text-neutral-600">output</p>
            <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-neutral-500">
              {d.output}
            </pre>
          </div>
        )}
        {d.error && <p className="whitespace-pre-wrap break-all text-red-400/80">{d.error}</p>}
      </>
    );
  }
  if (n.kind === 'rule') return row('rule', n.ruleName ?? n.ruleId ?? '—');
  if (n.kind === 'handler') return row('handler', n.handlerType ?? '—');
  return null;
}

/** 右上角独立明细区：点节点打开；点面板外（画布空白/其它区域）关闭。 */
export function MindmapDetailPanel({
  node,
  runningGroups,
  onClose,
}: {
  node: LaidNode;
  runningGroups: ReadonlySet<string>;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div
      className="absolute right-2 top-2 z-20 flex max-h-[78%] w-80 flex-col overflow-hidden rounded-lg border border-edge/[0.14] bg-neutral-900/95 shadow-mac"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-2 border-b border-edge/[0.08] px-3 py-2">
        <span className="text-xs font-semibold text-neutral-200">
          {t('hooks.mindmap.detailTitle')}
        </span>
        <Tooltip label={t('hooks.mindmap.closeDetail')} side="top" className="ml-auto">
          <button
            type="button"
            onClick={onClose}
            aria-label={t('hooks.mindmap.closeDetail')}
            className="rounded p-0.5 text-neutral-500 transition-colors hover:text-neutral-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className="space-y-2 overflow-y-auto px-3 py-2 text-11">
        <NodeDetail n={node} runningGroups={runningGroups} />
      </div>
    </div>
  );
}
