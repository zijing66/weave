import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { FieldHint } from '@/components/ui/field-hint';
import { useArchitectureSemanticJob } from './use-architecture-queries';

export function SemanticReviewTrigger({ projectId }: { projectId: number }) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const job = useArchitectureSemanticJob(projectId, jobId);
  const status = job.data?.job.status;

  const trigger = async () => {
    setBusy(true);
    try {
      const res = await api.startArchitectureSemanticReview(projectId, {});
      setJobId(res.jobId);
      show('success', t('arch.semantic.queued'));
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      show('error', /semantic-review-unavailable|not configured/i.test(msg) ? t('arch.semantic.unavailable') : msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={() => void trigger()} disabled={busy || status === 'queued' || status === 'running'}>
        {busy || status === 'queued' || status === 'running' ? t(`arch.semantic.${status ?? 'queued'}` as never) : t('arch.semantic.trigger')}
      </Button>
      <FieldHint>{t('arch.semantic.inferredNote')}</FieldHint>
      {status && status !== 'queued' && status !== 'running' && (
        <Badge variant={status === 'succeeded' ? 'skill' : status === 'failed' ? 'warning' : 'other'}>
          {t(`arch.semantic.${status}` as never)}
        </Badge>
      )}
    </div>
  );
}
