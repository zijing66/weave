import { createContext, useContext, type ReactNode } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  EVENT_TYPE_STYLES,
  formatTime,
  parseDetail,
  rawOf,
  summarizeEvent,
} from '@/lib/hook-payload';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { isCompactionEnd } from '@/lib/harness-catalog-core';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { LaidNode } from './layout';
import { ModelTag, StatusDot, tagCls } from './node-atoms';

// ---------------------------------------------------------------------------
// 节点渲染
// ---------------------------------------------------------------------------

export type MindmapData = {
  node: LaidNode;
  flash: boolean;
  /** dispatch 节点的规则显示名（规则名映射由组件算好传入）。 */
  ruleName?: string;
  onToggle: (key: string) => void;
  /** 点击节点 → 右上角独立明细面板。 */
  onOpenDetail: (node: LaidNode) => void;
  /** 组根节点挂「待答」tag（会话被阻塞问题挂起，调用方判定）→ 点击远程作答。 */
  answerable?: boolean;
  onOpenAnswer?: () => void;
};
export type MindmapFlowNode = Node<MindmapData, 'mindmap'>;

/** 执行中的组 id 集合（会话状态机是调用方的权威，本组件不自拉推断）。 */
export const RunningGroupsCtx = createContext<ReadonlySet<string>>(new Set());

export function MindmapNode({ data }: NodeProps<MindmapFlowNode>) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const runningGroups = useContext(RunningGroupsCtx);
  const { node, flash, onToggle, onOpenDetail, answerable, onOpenAnswer } = data;
  const chevron = node.expandable ? (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onToggle(node.key);
      }}
      className="shrink-0 rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.08] hover:text-neutral-200"
      aria-expanded={node.expanded}
    >
      {node.expanded ? (
        <ChevronDown className="h-3.5 w-3.5" />
      ) : (
        <ChevronRight className="h-3.5 w-3.5" />
      )}
    </button>
  ) : (
    <span className="w-4 shrink-0" />
  );

  let body: ReactNode = null;
  if (node.kind === 'group' && node.group) {
    const g = node.group;
    const head = g.preSession ? t('hooks.mindmap.preSession') : (g.prompt ?? '');
    const startedAt = g.events[0]?.createdAt;
    body = (
      <>
        <Tooltip label={g.prompt ?? head} className="block min-w-0">
          <span className="block truncate text-xs text-neutral-100">{head}</span>
        </Tooltip>
        <span className="mt-1 flex flex-wrap items-center gap-1">
          {g.preSession ? (
            <span className={tagCls('bg-neutral-800 text-neutral-300')}>{head}</span>
          ) : (
            <span className={tagCls('bg-cyan-900/40 text-cyan-300')}>prompt</span>
          )}
          {g.open &&
            (runningGroups.has(g.id) ? (
              <span className={tagCls('bg-emerald-900/40 text-emerald-300')}>
                {t('hooks.mindmap.runningTag')}
              </span>
            ) : (
              <span className={tagCls('bg-red-900/40 text-red-300')}>
                {t('hooks.mindmap.openTag')}
              </span>
            ))}
          {answerable && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenAnswer?.();
              }}
              className={tagCls(
                'bg-amber-900/50 font-medium text-amber-300 transition-colors hover:bg-amber-800/60 hover:text-amber-200',
              )}
            >
              {t('tasks.answerPendingTag')}
            </button>
          )}
          {g.subagentStops > 0 && (
            <span className={tagCls('bg-orange-900/40 text-orange-300')}>
              {t('hooks.mindmap.subagentCount', { n: g.subagentStops })}
            </span>
          )}
          {g.agentsDispatched > 0 && (
            <span className={tagCls('bg-fuchsia-900/40 text-fuchsia-300')}>
              {t('hooks.mindmap.agentDispatched', { n: g.agentsDispatched })}
            </span>
          )}
          {g.dispatches.length > 0 && (
            <span className={tagCls('bg-emerald-900/40 text-emerald-300')}>
              {t('hooks.mindmap.dispatchCount', { n: g.dispatches.length })}
            </span>
          )}
          {node.model && <ModelTag model={node.model} />}
          <span className="text-10 text-neutral-500">
            {t('catbar.items', { n: g.events.length })}
            {startedAt ? ` · ${formatTime(startedAt)}` : ''}
          </span>
        </span>
      </>
    );
  } else if (
    (node.kind === 'event' || node.kind === 'subagent' || node.kind === 'notification') &&
    node.event
  ) {
    const e = node.event;
    const isSub = node.kind === 'subagent';
    const summary = summarizeEvent(e);
    const compacted = isCompactionEnd(catalog.get(e.source)?.compaction, e.eventType, rawOf(e).source);
    body = (
      <>
        <span className="flex flex-wrap items-center gap-1">
          <span
            className={tagCls(EVENT_TYPE_STYLES[e.eventType] ?? 'bg-neutral-800 text-neutral-300')}
          >
            {e.eventType}
          </span>
          {compacted && (
            <span className={tagCls('bg-amber-900/40 text-amber-300')}>
              {t('hooks.mindmap.compactTag')}
            </span>
          )}
          {isSub && (
            <span className={tagCls('border border-orange-700/50 bg-orange-950/60 text-orange-300')}>
              subagent
            </span>
          )}
          {node.kind === 'notification' && (
            <span className={tagCls('border border-teal-700/50 bg-teal-950/60 text-teal-300')}>
              {t('hooks.mindmap.notifyTag')}
            </span>
          )}
          {node.agentId && (
            <span className="text-10 text-neutral-500">agent …{node.agentId.slice(-8)}</span>
          )}
          {node.model && <ModelTag model={node.model} />}
          {node.agentRunning && (
            <span className={tagCls('bg-amber-900/50 text-amber-300')}>
              {t('hooks.mindmap.agentRunning')}
            </span>
          )}
          <span className="text-10 text-neutral-500">{formatTime(e.createdAt)}</span>
        </span>
        {summary && (
          <Tooltip label={summary} className="mt-0.5 block min-w-0">
            <span
              className={cn(
                'block text-11 text-neutral-400',
                isSub ? 'line-clamp-2 text-orange-100/70' : 'truncate',
              )}
            >
              {summary}
            </span>
          </Tooltip>
        )}
      </>
    );
  } else if (node.kind === 'cluster' && node.clusterEvents) {
    const evs = node.clusterEvents;
    const counts = new Map<string, number>();
    for (const e of evs) {
      const name = parseDetail(e.payload).toolName ?? e.eventType;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const all = ranked.map(([n, c]) => `${n} ×${c}`).join(' · ');
    const top = ranked
      .slice(0, 3)
      .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))
      .join(' · ');
    body = (
      <>
        <span className="flex flex-wrap items-center gap-1">
          <span className={tagCls('bg-amber-900/40 text-amber-300')}>
            {t('hooks.mindmap.toolCluster')}
          </span>
          <span className="text-10 text-neutral-400">×{evs.length}</span>
          <span className="text-10 text-neutral-500">{formatTime(evs[0]!.createdAt)}</span>
        </span>
        <Tooltip label={all} className="mt-0.5 block min-w-0">
          <span className="block truncate text-11 text-neutral-400">
            {top}
            {ranked.length > 3 ? ` · +${ranked.length - 3}` : ''}
          </span>
        </Tooltip>
      </>
    );
  } else if (node.kind === 'subagent' && !node.event) {
    // 占位子节点：派发已发出、子代理事件（SubagentStop/返回通知）未到——
    // 派发即在锚下生出子节点，真实事件到达后替换，收到通知才闭环
    body = (
      <>
        <span className="flex flex-wrap items-center gap-1">
          <span className={tagCls('border border-orange-700/50 bg-orange-950/60 text-orange-300')}>
            subagent
          </span>
          {node.agentId && (
            <span className="text-10 text-neutral-500">agent …{node.agentId.slice(-8)}</span>
          )}
          {node.model && <ModelTag model={node.model} />}
          {node.agentRunning && (
            <span className={tagCls('bg-amber-900/50 text-amber-300')}>
              {t('hooks.mindmap.agentRunning')}
            </span>
          )}
        </span>
        <span className="mt-0.5 block text-11 text-neutral-400">
          {t('hooks.mindmap.agentPending')}
        </span>
      </>
    );
  } else if (node.kind === 'rule') {
    body = (
      <span className="flex items-center gap-1">
        <span className={tagCls('bg-blue-900/40 text-blue-300')}>rule</span>
        <Tooltip label={node.ruleName ?? node.ruleId ?? ''} className="min-w-0">
          <span className="block truncate text-xs text-blue-200">
            {node.ruleName ?? (node.ruleId ? `#${node.ruleId.slice(0, 12)}` : '')}
          </span>
        </Tooltip>
      </span>
    );
  } else if (node.kind === 'handler') {
    body = (
      <span className="flex items-center gap-1">
        <span className={tagCls('bg-purple-900/40 text-purple-300')}>handler</span>
        <span className="truncate text-xs text-purple-200">{node.handlerType}</span>
      </span>
    );
  } else if (node.kind === 'dispatch' && node.dispatch) {
    const d = node.dispatch;
    body = (
      <>
        <span className="flex items-center gap-1">
          <span className={tagCls('bg-emerald-900/40 text-emerald-300')}>
            {t('hooks.mindmap.dispatchTag')}
          </span>
          <Tooltip label={data.ruleName ?? d.ruleId} className="min-w-0">
            <span className="block truncate text-10 text-neutral-400">{data.ruleName ?? d.ruleId}</span>
          </Tooltip>
          <StatusDot status={d.status} />
        </span>
        <Tooltip label={d.prompt} className="mt-0.5 block min-w-0">
          <span className="block truncate text-11 text-neutral-400">{d.prompt}</span>
        </Tooltip>
      </>
    );
  }

  return (
    <div
      className={cn(
        'flex w-[280px] cursor-pointer items-start gap-1 rounded-lg border border-edge/[0.08] bg-neutral-900/95 px-2 py-1.5 shadow-mac transition-colors hover:border-edge/[0.18]',
        node.highlight && 'ring-1 ring-amber-400/70',
        flash && 'weave-node-flash',
      )}
      onClick={(e) => {
        e.stopPropagation(); // 阻止冒泡到画布的「关闭明细」
        onOpenDetail(node);
      }}
    >
      {/* 锚点分向（隐藏仅作连线锚定）：跨列层级右出左入；同列时序链底出顶入
          （防 U 型绕行大交叉）；closure 回边左侧出 → 根左侧入（走外侧通道）；
          簇右缘出在中点、回环入在 78%（同侧出进错开成 2 个连接点，防交叉） */}
      <Handle type="target" id="l" position={Position.Left} style={{ visibility: 'hidden' }} />
      <Handle type="target" id="t" position={Position.Top} style={{ visibility: 'hidden' }} />
      <Handle
        type="target"
        id="rt"
        position={Position.Right}
        style={{ visibility: 'hidden', top: '78%' }}
      />
      <Handle type="source" id="r" position={Position.Right} style={{ visibility: 'hidden' }} />
      <Handle type="source" id="b" position={Position.Bottom} style={{ visibility: 'hidden' }} />
      <Handle type="source" id="c" position={Position.Left} style={{ visibility: 'hidden' }} />
      {chevron}
      <div className="min-w-0 flex-1">
        {node.highlight ? (
          <Tooltip label={t('hooks.mindmap.pendingTip')} className="block min-w-0">
            <div className="min-w-0">{body}</div>
          </Tooltip>
        ) : (
          body
        )}
      </div>
    </div>
  );
}

export const nodeTypes = { mindmap: MindmapNode };
