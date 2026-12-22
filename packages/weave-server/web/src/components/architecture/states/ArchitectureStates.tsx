import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton, SkeletonRows } from '@/components/ui/skeleton';
import { useT } from '@/i18n/I18nProvider';
import { AlertTriangle, Network } from 'lucide-react';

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

export function ArchitectureEmptyState({ onReindex, pending }: { onReindex: () => void; pending: boolean }) {
  const t = useT();
  return (
    <Card className="flex flex-col items-center gap-2 p-6 text-center">
      <Network className="h-6 w-6 text-neutral-500" />
      <p className="text-sm text-neutral-300">{t('arch.notIndexed')}</p>
      <p className="max-w-md text-xs text-neutral-500">{t('arch.notIndexedHint')}</p>
      <Button size="sm" onClick={onReindex} disabled={pending}>
        {pending ? t('arch.indexing') : t('arch.reindex')}
      </Button>
    </Card>
  );
}
