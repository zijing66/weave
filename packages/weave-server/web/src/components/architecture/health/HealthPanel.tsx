import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SkeletonRows } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useArchitectureHealth } from '../use-architecture-queries';

export function HealthPanel({ projectId }: { projectId: number }) {
  const t = useT();
  const health = useArchitectureHealth(projectId);
  const metrics = health.data?.metrics ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('arch.health.title')}</CardTitle>
        {health.data?.computedAt && <span className="ml-auto text-10 text-neutral-500">{formatStamp(health.data.computedAt)}</span>}
      </CardHeader>
      <CardContent className="p-0">
        {health.isLoading && !health.data ? (
          <SkeletonRows rows={5} className="p-3" />
        ) : health.error && !health.data ? (
          <p className="p-3 text-xs text-red-400">{String(health.error)}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('arch.health.metric')}</TableHead>
                  <TableHead>{t('arch.health.value')}</TableHead>
                  <TableHead>{t('arch.health.status')}</TableHead>
                  <TableHead>{t('arch.health.formula')}</TableHead>
                  <TableHead>{t('arch.health.reason')}</TableHead>
                  <TableHead>{t('arch.health.evidence')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {metrics.map((m) => (
                  <TableRow key={m.id}>
                    <TableCell className="break-all text-11">{m.id}</TableCell>
                    <TableCell className="text-11">{m.value === null ? 'N/A' : `${m.value}${m.unit ? ` ${m.unit}` : ''}`}</TableCell>
                    <TableCell>
                      <Badge variant={m.status === 'ok' ? 'skill' : m.status === 'error' ? 'warning' : m.status === 'warning' ? 'warning' : 'other'}>
                        {m.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-10 text-neutral-500">{m.formulaVersion}</TableCell>
                    <TableCell className="break-all text-11 text-neutral-400">{m.reason ?? '-'}</TableCell>
                    <TableCell className="text-11">{m.evidenceRefs.length}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
