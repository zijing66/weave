import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  GuestError,
  NAME_KEY,
  PASS_KEY_PREFIX,
  REFRESH_MS,
  SHARE_INVALIDATE_PREFIX,
  guestErrorText,
  guestFetch,
  randomGuestName,
  storedName,
  type ShareMeta,
  type ShareSessionPayload,
  type ShareSessionState,
} from './share-data';
import { clearShareConvCache, readShareConvCache, writeShareConvCache } from './share-conv-cache';

export function useShareMeta(shareId: string) {
  const metaKey = useMemo(() => ['share-meta', shareId], [shareId]);
  const metaQuery = useQuery({
    queryKey: metaKey,
    queryFn: () => guestFetch<ShareMeta>(`/api/share/${shareId}/meta`),
    staleTime: Infinity,
    retry: false,
  });
  const meta = metaQuery.data ?? null;
  const notFound: 'revoked' | 'not-found' | null =
    metaQuery.error instanceof GuestError && metaQuery.error.status === 404
      ? metaQuery.error.reason === 'Share revoked'
        ? 'revoked'
        : 'not-found'
      : null;
  return { metaQuery, meta, notFound };
}

export function useShareLogin(shareId: string) {
  const queryClient = useQueryClient();
  const metaKey = useMemo(() => ['share-meta', shareId], [shareId]);
  const [password, setPassword] = useState(() => {
    // 本机记住的口令预填（验证成功过才落账）：进页即可直接点「进入」。
    try {
      return localStorage.getItem(PASS_KEY_PREFIX + shareId) ?? '';
    } catch {
      return '';
    }
  });
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [name, setName] = useState(storedName);

  const login = useCallback(async () => {
    setLoggingIn(true);
    setLoginError(null);
    try {
      await guestFetch(`/api/share/${shareId}/login`, {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
      // 本机记住口令（写失败不影响登录）：下次进页预填。
      try {
        localStorage.setItem(PASS_KEY_PREFIX + shareId, password);
      } catch {
        // 隐私模式写不进
      }
      setPassword('');
      // 名字登记：没存过就随机分配一枚并落盘（可改名）
      if (!storedName()) {
        const n = randomGuestName();
        setName(n);
        try {
          localStorage.setItem(NAME_KEY, n);
        } catch {
          // 隐私模式写不进
        }
      }
      queryClient.setQueryData<ShareMeta>(metaKey, (m) => (m ? { ...m, authenticated: true } : m));
    } catch (e) {
      setLoginError(guestErrorText(e));
    }
    setLoggingIn(false);
  }, [shareId, password, queryClient, metaKey]);

  return { password, setPassword, loginError, loggingIn, login, name, setName };
}

export function useShareSession(shareId: string, meta: ShareMeta | null) {
  const queryClient = useQueryClient();
  const metaKey = useMemo(() => ['share-meta', shareId], [shareId]);
  const sessionKey = useMemo(() => ['share-session', shareId], [shareId]);
  const lastId = useRef(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  // 数据面：**访客单开 SSE**（/share/:id/events，服务端按该分享会话过滤 hook
  // 帧，凭据 = share cookie）推新事件，断线浏览器自带重连 + since 补发；再挂
  // 一条 60s 慢速刷新拉会话行/旁白（转录派生面 hook 帧覆盖不了，顺带兜底判活
  // 与 cookie 滑动续期——观众账由服务端 SSE 连接自己摸）。401 回密码门。
  // 缓存：进页先读 IndexedDB 即时出画，SSE/刷新按 id 去重并入；落盘 2s 节流。
  // 翻页：首拍只有近 10 条，滚动到顶向上取更早（?before=<最老 id>），到分享
  // 下限为止（hasMore=false 停）。
  useEffect(() => {
    lastId.current = 0;
  }, [shareId]);

  const sessionQuery = useQuery({
    queryKey: sessionKey,
    enabled: meta?.authenticated === true,
    staleTime: Infinity,
    retry: false,
    refetchInterval: REFRESH_MS,
    refetchIntervalInBackground: true,
    queryFn: async () => {
      const after = lastId.current > 0 ? `?after=${lastId.current}` : '';
      try {
        const data = await guestFetch<ShareSessionPayload & { hasMore?: boolean }>(`/api/share/${shareId}/session${after}`);
        const prev = queryClient.getQueryData<ShareSessionState>(sessionKey);
        const prevEvents = prev?.payload.events ?? [];
        const seen = new Set(prevEvents.map((e) => e.id));
        const events = [...prevEvents, ...data.events.filter((e) => !seen.has(e.id))].sort((a, b) => a.id - b.id);
        for (const e of data.events) lastId.current = Math.max(lastId.current, e.id);
        const prevNarration = prev?.payload.narration;
        const narration =
          data.narration != null && prevNarration != null && data.narration.length === prevNarration.length
            ? prevNarration
            : data.narration;
        return {
          payload: {
            session: data.session ?? prev?.payload.session ?? null,
            events,
            narration,
            live: data.live ?? prev?.payload.live,
          },
          hasMore: after === '' ? data.hasMore === true : (prev?.hasMore ?? false),
        };
      } catch (e) {
        if (e instanceof GuestError && e.status === 401) {
          queryClient.setQueryData<ShareMeta>(metaKey, (m) => (m ? { ...m, authenticated: false } : m));
          queryClient.removeQueries({ queryKey: sessionKey });
          lastId.current = 0;
        }
        throw e;
      }
    },
  });
  const payload = sessionQuery.data?.payload ?? null;
  const hasMore = sessionQuery.data?.hasMore ?? false;

  // 进页先读缓存即时出画（服务端那拍已在路上对账）
  useEffect(() => {
    let alive = true;
    void readShareConvCache().then((cached) => {
      if (!alive || !cached) return;
      queryClient.setQueryData<ShareSessionState>(sessionKey, (prev) => {
        if (prev && prev.payload.events.length > 0) {
          const seen = new Set(prev.payload.events.map((e) => e.id));
          return {
            ...prev,
            payload: {
              ...prev.payload,
              events: [...cached.filter((e) => !seen.has(e.id)), ...prev.payload.events],
            },
          };
        }
        return {
          payload: { session: null, narration: null, events: cached },
          hasMore: prev?.hasMore ?? false,
        };
      });
    });
    return () => {
      alive = false;
    };
  }, [queryClient, sessionKey]);

  // 事件落盘（2s 节流）
  useEffect(() => {
    const events = sessionQuery.data?.payload.events;
    if (!events || events.length === 0) return;
    const timer = window.setTimeout(() => writeShareConvCache(shareId, events), 2_000);
    return () => window.clearTimeout(timer);
  }, [sessionQuery.data?.payload.events, shareId]);

  // 访客 SSE：hook 事件帧（带 eventId）即推即收；invalidate 全局键照发（弹幕
  // POST 落库即广播）——按 key 派发给本窗的失效订阅（DanmakuBar 的拉增量）。
  useEffect(() => {
    if (meta === null || !meta.authenticated) return;
    let source: EventSource | null = null;
    let since: string | null = null;
    const refetch = (): void => {
      void queryClient.refetchQueries({ queryKey: sessionKey });
    };
    const connect = (): void => {
      source = new EventSource(`/api/share/${shareId}/events${since ? `?since=${encodeURIComponent(since)}` : ''}`);
      source.onmessage = (ev) => {
        if (ev.lastEventId) since = ev.lastEventId;
        try {
          const frame = JSON.parse(ev.data) as { type?: string; kind?: string; eventId?: number; key?: string };
          if (frame.type === 'invalidate' && typeof frame.key === 'string') {
            window.dispatchEvent(new Event(SHARE_INVALIDATE_PREFIX + frame.key));
            return;
          }
          if (frame.type !== 'hook' || typeof frame.eventId !== 'number') return;
          refetch();
        } catch {
          // 坏帧丢掉
        }
      };
      source.onerror = () => {
        // EventSource 自带重连；401（凭据过期）时复核一次拉取，翻回密码门
        refetch();
      };
    };
    connect();
    return () => {
      source?.close();
    };
  }, [meta?.authenticated, queryClient, sessionKey, shareId]);

  // 向上翻页：拿最老一条之前的 50 条；滚回原位置由调用方持有锚点
  const loadEarlier = useCallback(async (): Promise<void> => {
    const oldest = sessionQuery.data?.payload.events[0]?.id;
    if (oldest == null || loadingEarlier || !hasMore) return;
    setLoadingEarlier(true);
    try {
      const data = await queryClient.fetchQuery({
        queryKey: ['share-session-earlier', shareId, oldest],
        queryFn: () => guestFetch<ShareSessionPayload & { hasMore?: boolean }>(`/api/share/${shareId}/session?before=${oldest}`),
        staleTime: Infinity,
      });
      queryClient.setQueryData<ShareSessionState>(sessionKey, (prev) => {
        if (!prev) return prev;
        const seen = new Set(prev.payload.events.map((e) => e.id));
        return {
          ...prev,
          payload: {
            ...prev.payload,
            events: [...data.events.filter((e) => !seen.has(e.id)), ...prev.payload.events],
          },
          hasMore: data.hasMore === true,
        };
      });
      // 翻页批次也进缓存
      if (data.events.length > 0) writeShareConvCache(shareId, data.events);
    } catch {
      // 翻页失败静默，下一拍轮询照常
    }
    setLoadingEarlier(false);
  }, [sessionQuery.data, loadingEarlier, hasMore, queryClient, sessionKey, shareId]);

  // 清理消息历史（右上角手动）：缓存整删 + 当前 payload 只留最近 10 条
  const clearHistory = useCallback((): void => {
    clearShareConvCache(shareId);
    queryClient.setQueryData<ShareSessionState>(sessionKey, (prev) =>
      prev ? { ...prev, payload: { ...prev.payload, events: prev.payload.events.slice(-10) } } : prev,
    );
  }, [shareId, queryClient, sessionKey]);

  return { payload, hasMore, loadingEarlier, loadEarlier, clearHistory };
}
