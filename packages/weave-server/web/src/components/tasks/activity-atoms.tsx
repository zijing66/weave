import { useEffect, useRef, useState } from 'react';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import type {
  ActivityAgentRow,
  ActivityMonitorRow,
  ActivityShellRow,
  ActivityWorkflowRow,
} from '@/lib/api';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { timeOf } from './activity-strip';

export type Detail =
  | { kind: 'agent'; agent: ActivityAgentRow }
  | { kind: 'shell'; shell: ActivityShellRow }
  | { kind: 'monitor'; monitor: ActivityMonitorRow }
  | { kind: 'workflow'; workflow: ActivityWorkflowRow };

/** 组 key（固定顺序见 spec §3.2；messages 排最后——流水类）。 */
export type GroupKey =
  | 'agents'
  | 'tasks'
  | 'shells'
  | 'monitors'
  | 'crons'
  | 'backgroundSessions'
  | 'workflows'
  | 'messages';

/**
 * 活动实体的统一五态（spec §5.1；由各类行数据映射）：
 * running 蓝（脉动）/ finished·stopped 灰 / waiting 琥珀 / failed 红。
 */
export type ActivityDot = 'running' | 'done' | 'failed' | 'waiting' | 'replied';

const DOT_CLASS: Record<ActivityDot, string> = {
  running: 'bg-blue-400 activity-dot-run',
  done: 'bg-neutral-600',
  failed: 'bg-red-400',
  waiting: 'bg-amber-500',
  replied: 'bg-emerald-400',
};

/** 活动状态点（脉动光环在 index.css：低频 1.8s 一轮；状态转灰走 transition）。 */
export function ActivityDotView({ state }: { state: ActivityDot }) {
  return (
    <span
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-500',
        DOT_CLASS[state],
      )}
    />
  );
}

/** 任务行三态点（独立语义：完成绿/进行中蓝/待办灰——完成≠活动结束，spec §5.2）。 */
export function TaskDotView({ status }: { status: string }) {
  return (
    <span
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full',
        status === 'completed' ? 'bg-green-500' : status === 'in_progress' ? 'bg-blue-400 activity-dot-run' : 'bg-neutral-600',
      )}
    />
  );
}

/** 对端身份色：名字哈希成稳定色相——同一对端在发送/接收/失败/历史四个模块里
 *  恒挂同色小点，跨模块一眼串起同一条对话线（宿主 SendMessage 没有回信关联
 *  id，不猜因果，只认身份）。 */
function peerHueOf(peer: string): number {
  let h = 0;
  for (let i = 0; i < peer.length; i++) h = (h * 31 + peer.charCodeAt(i)) % 360;
  return h;
}

export function PeerDot({ peer }: { peer: string }) {
  return (
    <span
      aria-hidden
      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
      style={{ backgroundColor: `hsl(${peerHueOf(peer)} 55% 60%)` }}
    />
  );
}

/** 组头右侧徽标：运行中>0 时「运行 n / 总 m」（运行数蓝），否则灰「总 m」；0 不隐藏。 */
export function CountBadge({ running, total }: { running: number; total: number }) {
  return (
    <span className="shrink-0 font-mono text-10 tabular-nums text-neutral-600">
      {running > 0 ? (
        <>
          <span className="text-blue-400">{running}</span>/{total}
        </>
      ) : (
        total
      )}
    </span>
  );
}

/** 轻量状态标签（bg 会话五态文字 / workflow 进度 / durable 标记共用）。 */
export function StateTag({ text, tone = 'default' }: { text: string; tone?: 'default' | 'amber' | 'red' | 'purple' }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded border px-1 py-px text-9 leading-tight',
        tone === 'default' && 'border-blue-500/30 text-blue-300',
        tone === 'amber' && 'border-amber-500/30 text-amber-300',
        tone === 'red' && 'border-red-500/30 text-red-300',
        tone === 'purple' && 'border-purple-500/30 text-purple-300',
      )}
    >
      {text}
    </span>
  );
}

/** 时刻文案（解析不出就不摆）。 */
export function stampOf(row: { startedAt?: string | null; updatedAt?: string | null; lastSeenAt?: string | null }): string | null {
  const iso = timeOf(row);
  return iso && Number.isFinite(Date.parse(iso)) ? formatStamp(iso) : null;
}

/** 入场动画的已见行 id 集（首拍灌满不播；已见集只增不减防 SSE 全量替换重播）。 */
export function useArrivalTracker(rows: string[], enabled: boolean): Set<string> {
  const seenRef = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!enabled) return;
    const seen = seenRef.current;
    if (!seen) {
      seenRef.current = new Set(rows);
      setFresh(new Set());
      return;
    }
    const added = rows.filter((k) => !seen.has(k));
    if (added.length === 0) return;
    for (const k of added) seen.add(k);
    setFresh(new Set(added));
  }, [rows, enabled]);
  return fresh;
}

/** 全部展开/折叠双按钮（父折叠条右侧一对）：展开钮执行全展开、折叠钮执行全
 *  折叠，两钮恒可用；stopPropagation 防触发本条自身的开合。 */
export function BulkToggle({
  onExpand,
  onCollapse,
}: {
  onExpand: () => void;
  onCollapse: () => void;
}) {
  const t = useT();
  return (
    <span className="flex shrink-0 items-center">
      <button
        type="button"
        aria-label={t('tasks.activityExpandAll')}
        onClick={(e) => {
          e.stopPropagation();
          onExpand();
        }}
        className="rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.08] hover:text-neutral-200"
      >
        <ChevronsUpDown className="h-3 w-3" />
      </button>
      <button
        type="button"
        aria-label={t('tasks.activityCollapseAll')}
        onClick={(e) => {
          e.stopPropagation();
          onCollapse();
        }}
        className="rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.08] hover:text-neutral-200"
      >
        <ChevronsDownUp className="h-3 w-3" />
      </button>
    </span>
  );
}
