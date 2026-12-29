import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { registerInvalidator, subscribeHook, subscribePush } from '@/lib/sse';

export function useSessionArtifacts(
  sessionId: string,
  opts: { history?: boolean; enabled?: boolean } = {},
) {
  const qc = useQueryClient();
  const history = opts.history === true;
  const timerRef = useRef<number | null>(null);
  const query = useQuery({
    queryKey: ['session-artifacts', sessionId, history],
    queryFn: () => api.sessionArtifacts(sessionId, { history }),
    enabled: opts.enabled !== false,
    staleTime: 0,
    retry: false,
  });
  useEffect(() => {
    const invalidate = (): void => {
      void qc.invalidateQueries({ queryKey: ['session-artifacts', sessionId] });
    };
    const offInvalidator = registerInvalidator('sessionArtifacts', invalidate);
    const offPush = subscribePush<{ sessionId?: string }>('sessionArtifacts', (p) => {
      if (!p?.sessionId || p.sessionId === sessionId) invalidate();
    });
    const offHook = subscribeHook(
      (f) => {
        if (f.sessionId !== sessionId) return;
        if (timerRef.current !== null) return;
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          invalidate();
        }, 1200);
      },
      ['event.ingested'],
    );
    return () => {
      offInvalidator();
      offPush();
      offHook();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [qc, sessionId]);
  return query;
}
