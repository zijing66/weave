import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type HarnessDescriptor,
  type HookEventRow,
  type SessionMessageRow,
  type SessionWidgets,
} from '@/lib/api';
import { conversationOf, withLocalOptimistic, type ConvEntry } from './conv-model';

/** 一页对话条目（默认首屏窗口 = 最新这一页；向上翻页同宽）。 */
export const CONV_PAGE = 10;
/** 首屏窗口按**渲染单元**计（连续过程输出整叠算 1 条，用户裁决）：页尾若落在
 *  叠层中间，最多再补拉这么多页凑单元数（防超长叠层把首屏拉爆）。 */
export const CONV_UNIT_TOPUP = 4;
/** 生成中那一行的素材窗口：取最近多少条事件（展示只挑最新那条有内容的）。 */
export const LIVE_FETCH = 40;
/** live 事件历史窗口（挂载/重连对账）：取最近多少条 live 事件落进对话流。 */
export const LIVE_HISTORY_FETCH = 200;
/** 向上翻页时每批补拉的 live 事件数（与对话页同向推进）。 */
export const LIVE_PAGE = 100;

export const convKeys = {
  newest: (sessionId: string) => ['conv', sessionId, 'newest'] as const,
  executions: (sessionId: string) => ['conv', sessionId, 'executions'] as const,
  widgets: (sessionId: string) => ['conv', sessionId, 'widgets'] as const,
  messages: (sessionId: string) => ['conv', sessionId, 'messages'] as const,
  live: (sessionId: string) => ['conv', sessionId, 'live'] as const,
  plan: (sessionId: string) => ['conv', sessionId, 'plan'] as const,
  preQuestion: (sessionId: string) => ['conv', sessionId, 'pre-question'] as const,
  answers: (sessionId: string) => ['conv', sessionId, 'answers'] as const,
  narration: (sessionId: string) => ['conv', sessionId, 'narration'] as const,
  rewinds: (sessionId: string) => ['conv', sessionId, 'rewinds'] as const,
};

/** 最新一页：与手上这批重叠就续接（保留翻过的旧页），不重叠整批换成新页
 *  ——宁可重翻，也不留一段看不见的空档。首屏窗口按渲染单元计：页尾落在
 *  叠层中间就再往前补拉，直到凑满 CONV_PAGE 个单元（或到头/补拉次数用尽）。 */
export function useConvNewestQuery(deps: {
  projectId: number;
  sessionId: string;
  descriptor: HarnessDescriptor;
  convTypes: string[];
}) {
  const { projectId, sessionId, descriptor, convTypes } = deps;
  const typesKey = convTypes.join(',');
  return useQuery({
    queryKey: [...convKeys.newest(sessionId), projectId, typesKey],
    queryFn: async (): Promise<{ page: ConvEntry[]; headDone: boolean }> => {
      if (convTypes.length === 0) return { page: [], headDone: true };
      const events = await api.listSessionHooks(
        projectId,
        sessionId,
        CONV_PAGE,
        undefined,
        convTypes,
      );
      let page = conversationOf(events, descriptor.lifecycle, descriptor.compaction);
      let headDone = events.length < CONV_PAGE;
      // 页首是一记闭轮/压缩而页内没有它的配对开轮 = limit 在轮中间截断（那轮的
      // UPS 裁在页外）：往前补拉，直到页首是开轮、到头、或补拉次数用尽。
      const headIsClose = (e: ConvEntry | undefined): boolean => e?.role !== 'user';
      for (
        let tops = 0;
        !headDone &&
        tops < CONV_UNIT_TOPUP &&
        headIsClose(page[0]) &&
        page.some((e) => e.role === 'user');
        tops++
      ) {
        const older = await api.listSessionHooks(
          projectId,
          sessionId,
          CONV_PAGE,
          page[0]?.eventId,
          convTypes,
        );
        if (older.length === 0) {
          headDone = true;
          break;
        }
        page = [...conversationOf(older, descriptor.lifecycle, descriptor.compaction), ...page];
        headDone = older.length < CONV_PAGE;
      }
      return { page, headDone };
    },
  });
}

/** 会话级只读派生面（计划/提问前说明/作答回显/回退锚点/命令回显/widget）：各是一次
 *  独立查询，SSE 帧驱动失效；取不到就当没有（null / 空面），不挡对话也不报错。 */
export function useConvAuxQueries(sessionId: string) {
  const executionsQuery = useQuery({
    queryKey: convKeys.executions(sessionId),
    queryFn: async () => (await api.listCommandExecutions(sessionId)).executions,
  });
  const widgetsQuery = useQuery({
    queryKey: convKeys.widgets(sessionId),
    queryFn: () => api.sessionWidgets(sessionId),
  });
  const planQuery = useQuery({
    queryKey: convKeys.plan(sessionId),
    queryFn: () => api.sessionPlan(sessionId),
  });
  const preQuestionQuery = useQuery({
    queryKey: convKeys.preQuestion(sessionId),
    queryFn: () => api.sessionPreQuestion(sessionId),
  });
  const answersQuery = useQuery({
    queryKey: convKeys.answers(sessionId),
    queryFn: () => api.sessionAnswers(sessionId),
  });
  const rewindsQuery = useQuery({
    queryKey: convKeys.rewinds(sessionId),
    queryFn: () => api.sessionRewinds(sessionId),
  });
  const widgets: SessionWidgets | null =
    widgetsQuery.data ?? (widgetsQuery.isError ? { supported: false, calls: null } : null);
  return {
    plan: planQuery.data ?? null,
    preQuestion: preQuestionQuery.data ?? null,
    answers: answersQuery.data ?? null,
    rewinds: rewindsQuery.data ?? null,
    executions: executionsQuery.data ?? null,
    widgets,
  };
}

/** 在途投递面（消息域管道视图，送达即删的本地队列 + 内存态）：查询缓存是唯一
 *  落点——乐观行与回执补丁直接写缓存，全量刷新按 `withLocalOptimistic` 给未落定
 *  的本地行让路。 */
export function useConvMessagesQuery(sessionId: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: convKeys.messages(sessionId),
    queryFn: async (): Promise<SessionMessageRow[]> => {
      const rows = await api.listSessionMessages(sessionId);
      const prev = queryClient.getQueryData<SessionMessageRow[] | null>(convKeys.messages(sessionId));
      return withLocalOptimistic(prev ?? null, rows, sessionId);
    },
  });
  const setMessages = useCallback<Dispatch<SetStateAction<SessionMessageRow[] | null>>>(
    (updater) => {
      queryClient.setQueryData<SessionMessageRow[] | null>(convKeys.messages(sessionId), (prev) => {
        const cur = prev ?? null;
        return typeof updater === 'function' ? updater(cur) : updater;
      });
    },
    [queryClient, sessionId],
  );
  const refreshMessages = useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: convKeys.messages(sessionId), exact: true });
  }, [queryClient, sessionId]);
  return { messages: query.data ?? null, setMessages, refreshMessages, error: query.error };
}

/** 生成中滚动带的素材：最近几十条事件（不分类型，工具调用才是有内容的那批）。
 *  纯装饰面——取不到就退回「生成中…」，不报错也不挡发送。帧直写按 eventId 幂等
 *  并进窗口，窗口按 LIVE_FETCH 裁头。 */
export function useConvLiveQuery(deps: { projectId: number; sessionId: string; harness: string }) {
  const { projectId, sessionId, harness } = deps;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: [...convKeys.live(sessionId), projectId],
    queryFn: () => api.listSessionHooks(projectId, sessionId, LIVE_FETCH),
    enabled: false,
  });
  const absorbLive = useCallback(
    (eventId: number, eventType: string, payload: string, at?: string): HookEventRow => {
      const row: HookEventRow = {
        id: eventId,
        projectId,
        source: harness,
        eventType,
        sessionId,
        payload,
        createdAt: at ?? new Date().toISOString(),
      };
      queryClient.setQueryData<HookEventRow[]>([...convKeys.live(sessionId), projectId], (prev) => {
        const list = prev ?? [];
        if (list.some((e) => e.id === eventId)) return list;
        const next = [...list, row];
        return next.length > LIVE_FETCH ? next.slice(next.length - LIVE_FETCH) : next;
      });
      return row;
    },
    [queryClient, projectId, sessionId, harness],
  );
  const resetLive = useCallback((): void => {
    queryClient.setQueryData<HookEventRow[]>([...convKeys.live(sessionId), projectId], []);
  }, [queryClient, projectId, sessionId]);
  const refreshLive = useCallback(async (): Promise<void> => {
    await queryClient.fetchQuery({
      queryKey: [...convKeys.live(sessionId), projectId],
      queryFn: () => api.listSessionHooks(projectId, sessionId, LIVE_FETCH),
      staleTime: 0,
    });
  }, [queryClient, projectId, sessionId]);
  return { liveEvents: query.data ?? [], absorbLive, resetLive, refreshLive };
}

/** 旁白全量对账（转录里认的）：整份重并（摘旧段再插新段）——转录被压缩重写
 *  / 换文件后旧段随 daemon 全量重解析自然退场，append 永不删会留孤儿。读崩
 *  保留旧值。**失败单次重试**（治本）：旁白的触发面只有挂载与轮边界帧——
 *  刷新恰逢 daemon 热重启时首拉失败，此后会话若没有新 hook 事件就永远不再
 *  拉，气泡永久缺失（2026-12-03 用户实测）。本失败段 5s 后补一记（窗口数秒
 *  级；成功即复位，不指数、不无限），与事件侧的三条自愈路对齐。 */
export function useConvNarrationQuery(sessionId: string) {
  const query = useQuery({
    queryKey: convKeys.narration(sessionId),
    queryFn: () => api.sessionNarration(sessionId),
    retry: 1,
    retryDelay: 5000,
  });
  const ready = query.isSuccess || query.isError || query.failureCount > 0;
  return { segs: query.data ?? null, ready, query };
}
