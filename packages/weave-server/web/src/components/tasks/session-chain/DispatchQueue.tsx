import { useCallback, useMemo, useState } from 'react';
import { api, type HookDispatch, type HookRule, type SessionRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Combobox } from '@/components/ui/combobox';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { sessionLabel } from '@/lib/hook-payload';

/**
 * 待派发区：未投送的 pending 指令（且规则作用于本项目），选活跃会话后派发
 * （结果在事件链高亮）。派发账来自全局状态总线（弹出窗 = 共享账），任一窗
 * 派发全窗可见。
 */
export function DispatchQueue({
  dispatches,
  rules,
  sessions,
  refreshStatus,
}: {
  dispatches: HookDispatch[];
  rules: HookRule[];
  sessions: SessionRow[] | null;
  refreshStatus: () => Promise<string | null>;
}) {
  const t = useT();
  const fb = useActionFeedback();
  /** 待派发行的目标会话（缺省 = 最近活跃会话）。 */
  const [assign, setAssign] = useState<Record<number, string>>({});
  /** 待派发清单：未投送的 pending 指令，且规则作用于本项目（本项目+全局规则）。 */
  const pendingToDispatch = useMemo(
    () =>
      dispatches.filter(
        (d) => d.status === 'pending' && d.sessionId === null && rules.some((r) => r.id === d.ruleId),
      ),
    [dispatches, rules],
  );
  const runDispatch = useCallback(
    (dispatchId: number, target: string): void => {
      void fb.run(
        `dispatch:${dispatchId}`,
        async () => {
          await api.runHookDispatch(dispatchId, target);
          await refreshStatus();
        },
        { fail: (e) => t('tasks.dispatchRunFailed', { error: errorText(e) }) },
      );
    },
    [fb, refreshStatus, t],
  );

  if (pendingToDispatch.length === 0) return null;
  return (
    <div className="mb-2 shrink-0 rounded-lg border border-amber-500/20 bg-amber-500/[0.04] px-2 py-1.5">
      <div className="flex items-center gap-1.5">
        <span className="text-11 font-medium text-amber-300">
          {t('tasks.dispatchQueue', { n: pendingToDispatch.length })}
        </span>
        <span className="text-10 text-amber-200/50">{t('tasks.dispatchHint')}</span>
      </div>
      <ul className="mt-1 space-y-1">
        {pendingToDispatch.map((d) => {
          const target = assign[d.id] ?? sessions?.[0]?.sessionId ?? '';
          return (
            <li key={d.id} className="flex items-center gap-2">
              <Tooltip label={d.prompt} className="min-w-0 flex-1">
                <span className="block truncate text-11 text-neutral-300">{d.prompt}</span>
              </Tooltip>
              <Combobox
                value={target}
                onChange={(v) => setAssign((prev) => ({ ...prev, [d.id]: v }))}
                className="shrink-0 rounded bg-neutral-900 px-1.5 py-0.5 text-11"
                options={(sessions ?? []).map((s) => ({
                  value: s.sessionId,
                  label: sessionLabel(s.title, s.sessionId),
                }))}
              />
              <button
                type="button"
                disabled={!target || fb.stateOf(`dispatch:${d.id}`) === 'loading'}
                onClick={() => runDispatch(d.id, target)}
                className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-700/80 px-2 py-0.5 text-11 font-medium text-white transition-colors hover:bg-emerald-600 disabled:opacity-40"
              >
                <FeedbackIcon state={fb.stateOf(`dispatch:${d.id}`)} className="h-3 w-3" />
                {t('tasks.dispatchRun')}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
