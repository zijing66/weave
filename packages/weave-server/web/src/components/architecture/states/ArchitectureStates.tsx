import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton, SkeletonRows } from '@/components/ui/skeleton';
import { useT } from '@/i18n/I18nProvider';
import { AlertTriangle, Network } from 'lucide-react';
import type { ArchitectureOverviewResponse } from '@/lib/api';
import { formatEtaSeconds } from '../architecture-model';

type IndexProgress = NonNullable<ArchitectureOverviewResponse['progress']>;

export function ArchitectureGlobalEmpty() {
  const t = useT();
  return (
    <Card className="mx-auto flex max-w-md flex-col items-center gap-2 p-6 text-center">
      <Network className="h-6 w-6 text-sky-400" />
      <p className="text-sm text-neutral-300">{t('arch.globalEmpty')}</p>
    </Card>
  );
}

export function ArchitectureLoading() {
  return (
    <Card className="space-y-3 p-3" aria-busy="true">
      <div className="flex items-center gap-2">
        <Skeleton className="h-5 w-24 rounded-full" />
        <Skeleton className="ml-auto h-7 w-16 rounded-lg" />
        <Skeleton className="h-7 w-20 rounded-lg" />
      </div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-5">
        {Array.from({ length: 8 }, (_, index) => (
          <div key={index} className="space-y-1.5 rounded-lg border border-edge/[0.08] p-3">
            <Skeleton className="h-2.5 w-16" />
            <Skeleton className="h-4 w-12" />
          </div>
        ))}
      </div>
      <SkeletonRows rows={5} className="p-0" />
    </Card>
  );
}

export function ArchitectureErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useT();
  return (
    <Card className="flex flex-col items-center gap-2 p-6 text-center">
      <AlertTriangle className="h-5 w-5 text-red-400" />
      <p className="text-xs text-neutral-400">{t('arch.loadFailed')}</p>
      <p className="max-w-md break-all text-11 text-red-400">{message}</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        {t('arch.retry')}
      </Button>
    </Card>
  );
}

export function ArchitectureEmptyState({
  onReindex,
  pending,
  progress,
  disabled = false,
  providerRequired = false,
}: {
  onReindex: () => void;
  pending: boolean;
  progress?: IndexProgress | null;
  disabled?: boolean;
  providerRequired?: boolean;
}) {
  const t = useT();
  const percent = progress?.percent ?? null;
  const eta = formatEtaSeconds(progress?.etaSeconds ?? null);
  const progressText =
    percent === null
      ? pending
        ? t('arch.progress.discovering')
        : null
      : eta
        ? t('arch.progress.summary', { percent, eta })
        : t('arch.progress.summaryNoEta', { percent });
  return (
    <Card className="flex flex-col items-center gap-2 p-6 text-center">
      <Network className="h-6 w-6 text-neutral-500" />
      <p className="text-sm text-neutral-300">{t('arch.notIndexed')}</p>
      <p className="max-w-md text-xs text-neutral-500">{t('arch.notIndexedHint')}</p>
      {providerRequired && (
        <p className="max-w-md text-xs text-amber-400">{t('arch.provider.required')}</p>
      )}
      {pending && progressText && (
        <div className="w-full max-w-xs space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-neutral-800">
            <div
              className="h-full rounded-full bg-sky-500 transition-[width] duration-500"
              style={{ width: `${percent ?? 0}%` }}
            />
          </div>
          <p className="text-11 text-neutral-400">{progressText}</p>
        </div>
      )}
      <Button size="sm" onClick={onReindex} disabled={pending || disabled}>
        {pending ? t('arch.indexing') : t('arch.reindex')}
      </Button>
    </Card>
  );
}
