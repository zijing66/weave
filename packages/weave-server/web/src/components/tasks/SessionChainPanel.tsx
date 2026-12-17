import { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { copyText } from '@/lib/clipboard';
import { sessionLabel } from '@/lib/hook-payload';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { canInterrupt, hasTurnSignal } from './session-status';
import { useSessionStatus } from './session-status-store';
import { useSessionChainData } from './session-chain/use-session-chain-data';
import { useChainGroups } from './session-chain/use-chain-groups';
import { useChainPagination } from './session-chain/use-chain-pagination';
import { ChainHeader } from './session-chain/ChainHeader';
import { DispatchQueue } from './session-chain/DispatchQueue';
import { ChainGroupList } from './session-chain/ChainGroupList';
import { ChainAnswerDialog } from './session-chain/ChainAnswerDialog';

/**
 * 事件链面板（会话级、数据自持）：事件拉取与拉动加载、SSE 帧驱动的防抖刷新、
 * 分组与搜索、待派发区、停止/作答——生命周期随挂载它的对话窗。主窗（inline 与
 * 链弹窗）与弹出窗共用同一份组件；数据来自全局会话状态总线（弹出窗 = 共享账），
 * 本组件不再自拼会话行判据。
 */
export function SessionChainPanel({ sessionId, projectId }: { sessionId: string; projectId: number }) {
  const t = useT();
  const fb = useActionFeedback();
  const { show } = useToast();
  const { sessions, statuses, questions, dispatches, refresh: refreshStatus } = useSessionStatus();
  const { events, loading, rules, olderExhausted, fetchNextPage, isFetchingNextPage, dispatchesBySession } =
    useSessionChainData({ projectId, sessionId, dispatches });

  /** 展开组：'' = 默认全折叠（画布点击才按需挂载），其余 = 固定该组。 */
  const [expandedGroupId, setExpandedGroupId] = useState<string>('');
  /** 折叠条搜索：按组头可见文字过滤（开组 prompt 为主）；空串 = 不过滤。 */
  const [search, setSearch] = useState('');
  const [answerOpen, setAnswerOpen] = useState(false);

  const row = sessions?.find((s) => s.sessionId === sessionId) ?? null;
  const status = statuses.get(sessionId) ?? 'open';
  const catalog = useHarnessCatalog();
  const lifecycle = catalog.get(row?.harness)?.lifecycle ?? null;
  const entry = questions.get(sessionId) ?? null;

  useEffect(() => {
    setExpandedGroupId('');
    setSearch('');
  }, [sessionId]);

  const sessionDispatches = useMemo(
    () => dispatchesBySession.get(sessionId) ?? [],
    [dispatchesBySession, sessionId],
  );
  const { groups, activeGroupId, matchedGroups, query } = useChainGroups({
    events,
    sessionDispatches,
    lifecycle,
    olderExhausted,
    expandedGroupId,
    search,
  });
  const { listRef, pull, shownGroups, olderRemaining, hasOlder, loadOlderGroups, loadAll } =
    useChainPagination({
      sessionId,
      groups,
      matchedGroups,
      expandedGroupId,
      eventsCount: events.length,
      olderExhausted,
      query,
      fetchNextPage,
      isFetchingNextPage,
    });

  /** 折叠条复制 prompt：复制该组开组 prompt 原文（1.5s 换 ✓ 反馈）。 */
  const [copiedGroupId, setCopiedGroupId] = useState<string | null>(null);
  const copyGroupPrompt = (g: { id: string; prompt?: string }): void => {
    if (!g.prompt) return;
    void copyText(g.prompt).then((ok) => {
      if (!ok) {
        show('error', t('common.copyFailed'));
        return;
      }
      setCopiedGroupId(g.id);
      window.setTimeout(() => setCopiedGroupId(null), 1500);
    });
  };

  /** 停止按钮露不露：回合开合信号不可信的 harness 传 undefined 让判据回落到状态。 */
  const stoppable = canInterrupt(status, hasTurnSignal(lifecycle) ? row?.turnOpen : undefined);
  const onInterrupt = (): void => {
    void fb.run(
      `interrupt:${sessionId}`,
      async () => {
        await api.interruptSession(sessionId);
      },
      { fail: (e) => t('tasks.stopFail', { error: errorText(e) }) },
    );
  };

  const latestGroupId = groups.length > 0 ? groups[groups.length - 1]!.id : null;

  return (
    <section className="flex min-w-0 min-h-0 flex-1 flex-col">
      <ChainHeader
        search={search}
        onSearchChange={setSearch}
        matchedCount={matchedGroups ? matchedGroups.length : null}
      />

      {/* 待派发区：未投送的 pending 指令——选活跃会话后派发（结果在事件链高亮）。
          派发账来自全局状态总线（弹出窗 = 共享账），任一窗派发全窗可见。 */}
      <DispatchQueue
        dispatches={dispatches}
        rules={rules}
        sessions={sessions}
        refreshStatus={refreshStatus}
      />

      {!sessionId ? (
        <p className="flex min-h-0 flex-1 items-center justify-center text-xs text-neutral-600">
          {t('tasks.selectHint')}
        </p>
      ) : loading && events.length === 0 ? (
        <p className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-xs text-neutral-600">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('hooks.loading')}
        </p>
      ) : events.length === 0 ? (
        <p className="flex min-h-0 flex-1 items-center justify-center text-xs text-neutral-600">
          {t('tasks.chainEmpty')}
        </p>
      ) : groups.length === 0 ? (
        /* 有事件、但最新窗口被长 turn 截成尾巴（没有 prompt 可开组）——正在向
           前补拉更早批次，不得冒充「该会话还没有采集到事件」。 */
        <p className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-xs text-neutral-600">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('tasks.chainCatchUp')}
        </p>
      ) : matchedGroups && matchedGroups.length === 0 ? (
        /* 搜索无命中：更早批次还在补拉时不能断言无匹配（继续转圈），翻到底才落定。 */
        <p className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-xs text-neutral-600">
          {olderExhausted ? (
            t('tasks.searchNoMatch')
          ) : (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('tasks.chainCatchUp')}
            </>
          )}
        </p>
      ) : (
        <ChainGroupList
          sessionId={sessionId}
          projectId={projectId}
          shownGroups={shownGroups}
          latestGroupId={latestGroupId}
          activeGroupId={activeGroupId}
          status={status}
          harness={row?.harness ?? null}
          entry={entry}
          stoppable={stoppable}
          copiedGroupId={copiedGroupId}
          interruptState={fb.stateOf(`interrupt:${sessionId}`)}
          onToggle={setExpandedGroupId}
          onCopy={copyGroupPrompt}
          onInterrupt={onInterrupt}
          onOpenAnswer={() => setAnswerOpen(true)}
          listRef={listRef}
          pull={pull}
          hasOlder={hasOlder}
          olderRemaining={olderRemaining}
          loadOlderGroups={loadOlderGroups}
          loadAll={loadAll}
        />
      )}

      {/* 待答作答弹窗（组件自带，主窗/弹出窗同一枚）：数据走独立 API。 */}
      {answerOpen && entry && (
        <ChainAnswerDialog
          sessionId={sessionId}
          label={sessionLabel(row?.title ?? null, sessionId)}
          entry={entry}
          refreshStatus={refreshStatus}
          onClose={() => setAnswerOpen(false)}
        />
      )}
    </section>
  );
}
