import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type CaptureRow } from '@/lib/api';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { FieldHint } from '@/components/ui/field-hint';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { registerInvalidator } from '@/lib/sse';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { useT } from '@/i18n/I18nProvider';
import { Zap } from 'lucide-react';

/** user 档采集（§6-2d）：跨项目事件采集的地基开关，全局配置区独占。 */
export function CaptureSection() {
  const t = useT();
  const catalog = useHarnessCatalog();
  const { show } = useToast();
  const fb = useActionFeedback();
  const queryClient = useQueryClient();
  const captureQuery = useQuery({
    queryKey: ['capture'],
    queryFn: () => api.getCapture(),
    staleTime: Infinity,
    retry: false,
  });
  const rows = captureQuery.data ?? null;

  useEffect(
    () =>
      registerInvalidator('capture', () => {
        void queryClient.invalidateQueries({ queryKey: ['capture'] });
      }),
    [queryClient],
  );

  // 无 capture 槽的 harness 不出行（服务端按能力面枚举，前端不写白名单）。
  if (rows === null || rows.length === 0) return null;

  const toggle = (row: CaptureRow, enabled: boolean): void => {
    void fb.run(
      `capture:${row.harness}`,
      async () => {
        const next = await api.putCapture(row.harness, enabled);
        queryClient.setQueryData<CaptureRow[]>(['capture'], (prev) =>
          prev?.map((r) => (r.harness === next.harness ? next : r)) ?? prev,
        );
        show('success', enabled ? t('hooks.capture.onOk') : t('hooks.capture.offOk'));
      },
      { fail: (e) => t('hooks.capture.fail', { error: errorText(e) }) },
    );
  };

  return (
    <Card>
      <CardHeader className="flex-row items-center gap-2 space-y-0">
        <CardTitle className="text-sm">{t('hooks.capture.title')}</CardTitle>
        <FieldHint>
          {t('hooks.capture.hint')}
          <br />
          {t('hooks.capture.note')}
        </FieldHint>
      </CardHeader>
      <CardContent className="space-y-2">
        {rows.map((row) => (
          <div
            key={row.harness}
            className="flex items-center gap-2 rounded-md border border-edge/[0.06] bg-edge/[0.015] px-2 py-1.5"
          >
            <Zap className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span className="shrink-0 text-xs font-medium text-neutral-200">
              {catalog.labelOf(row.harness)}
            </span>
            {row.installed && !row.helperPresent && (
              <Tooltip label={t('hooks.capture.halfTip')}>
                <Badge variant="warning">{t('hooks.capture.half')}</Badge>
              </Tooltip>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-2">
              <FeedbackIcon state={fb.stateOf(`capture:${row.harness}`)} className="h-3 w-3" />
              <Tooltip label={t('hooks.capture.toggleTip')}>
                <Switch checked={row.installed} onChange={(v) => toggle(row, v)} />
              </Tooltip>
            </span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
