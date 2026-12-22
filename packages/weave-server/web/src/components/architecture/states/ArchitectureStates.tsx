import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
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
  const t = useT();
  return (
    <Card className="flex items-center justify-center p-6 text-xs text-neutral-500">
      {t('arch.loading')}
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
