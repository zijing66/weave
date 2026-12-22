import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { FieldHint } from '@/components/ui/field-hint';
import { SkeletonRows } from '@/components/ui/skeleton';
import { useArchitectureSemanticJob, useArchitectureSemanticJobs } from './use-architecture-queries';

export function SemanticReviewTrigger({ projectId }: { projectId: number }) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showJobs, setShowJobs] = useState(false);
  const job = useArchitectureSemanticJob(projectId, jobId);
  const jobs = useArchitectureSemanticJobs(projectId, 10);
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

  const cancel = async (id: string) => {
    try {
      await api.cancelArchitectureSemanticJob(projectId, id);
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    } catch (err) {
      show('error', err instanceof Error ? err.message : String(err));
    }
  };

  const list = jobs.data?.jobs ?? [];
  return (
    <div className="flex flex-col gap-2">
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
        <Button size="sm" variant="ghost" onClick={() => setShowJobs((v) => !v)}>
          {t('arch.semantic.jobs')} ({list.length})
        </Button>
      </div>
      {showJobs && (
        <div className="max-h-56 min-w-[220px] space-y-1 overflow-y-auto rounded-lg border border-edge/[0.08] p-2">
          {jobs.isLoading && !jobs.data ? (
            <SkeletonRows rows={3} className="p-0" />
          ) : list.length === 0 ? (
            <p className="text-11 text-neutral-500">{t('arch.semantic.noJobs')}</p>
          ) : (
            list.map((j) => (
              <div key={j.id} className="flex flex-wrap items-center gap-1.5 text-10 text-neutral-400">
                <Badge variant={j.status === 'succeeded' ? 'skill' : j.status === 'failed' ? 'warning' : 'other'}>{j.status}</Badge>
                <span className="font-mono">{j.id.slice(0, 12)}</span>
                {j.model && <span>{j.model}</span>}
                {j.cacheHit && <span>{t('arch.semantic.cacheHit')}</span>}
                {j.proposalIds && j.proposalIds.length > 0 && (
                  <span>{t('arch.semantic.proposals')}: {j.proposalIds.length}</span>
                )}
                {j.error && <span className="break-all text-amber-400">{j.error}</span>}
                {(j.status === 'queued' || j.status === 'running') && (
                  <Button size="sm" variant="ghost" onClick={() => void cancel(j.id)}>
                    {t('arch.semantic.cancel')}
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
