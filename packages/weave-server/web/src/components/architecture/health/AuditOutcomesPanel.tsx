import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SkeletonCards, SkeletonRows } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useArchitectureAuditOutcomes } from '../use-architecture-queries';

function percent(rate: number | null): string {
  return rate === null ? 'N/A' : `${Math.round(rate * 100)}%`;
}

function Metric({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-edge/[0.08] p-2">
      <div className="text-11 text-neutral-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold text-neutral-100">{value}</div>
      {sub && <div className="break-words text-10 text-neutral-500">{sub}</div>}
    </div>
  );
}

export function AuditOutcomesPanel({ projectId }: { projectId: number }) {
  const t = useT();
  const outcomes = useArchitectureAuditOutcomes(projectId);
  const data = outcomes.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('arch.audit.title')}</CardTitle>
        {data?.computedAt && <span className="ml-auto text-10 text-neutral-500">{formatStamp(data.computedAt)}</span>}
      </CardHeader>
      <CardContent className="space-y-3">
        {outcomes.isLoading && !data ? (
          <div className="space-y-3" aria-busy="true">
            <SkeletonCards count={4} />
            <SkeletonRows rows={4} className="p-0" />
          </div>
        ) : outcomes.error && !data ? (
          <p className="break-all text-xs text-red-400">{String(outcomes.error)}</p>
        ) : data ? (
          data.checks.total === 0 ? (
            <p className="text-xs text-neutral-500">{t('arch.audit.noChecksHint')}</p>
          ) : (
          <>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
              <Metric
                label={t('arch.audit.hookBlocked')}
                value={String(data.hooks.blocked)}
                sub={`${t('arch.audit.hookChecks')} ${data.hooks.checks} · ${t('arch.audit.interceptionRate')} ${percent(data.hooks.interceptionRate)}`}
              />
              <Metric
                label={t('arch.audit.fixRate')}
                value={percent(data.codeFix.rate)}
                sub={
                  data.codeFix.rate === null
                    ? (data.codeFix.reasonCode ? t(`arch.audit.reason.${data.codeFix.reasonCode}` as never) : t('arch.audit.fixRateNa'))
                    : `${t('arch.audit.resolved')} ${data.codeFix.resolved} · ${t('arch.audit.stillOpen')} ${data.codeFix.stillOpen} · ${t('arch.audit.newViolations')} ${data.codeFix.newViolations}`
                }
              />
              <Metric
                label={t('arch.audit.totalChecks')}
                value={String(data.checks.total)}
                sub={`${t('arch.audit.blockedChecks')} ${data.checks.blocked}`}
              />
              <Metric
                label={t('arch.audit.proposalAcceptance')}
                value={percent(data.proposals.acceptanceRate)}
                sub={`${t('arch.audit.accepted')} ${data.proposals.accepted} · ${t('arch.audit.pending')} ${data.proposals.pending}`}
              />
            </div>
            {data.recent.length === 0 ? (
              <p className="text-xs text-neutral-500">{t('arch.audit.noChecks')}</p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('arch.audit.time')}</TableHead>
                      <TableHead>{t('arch.audit.trigger')}</TableHead>
                      <TableHead>{t('arch.audit.scope')}</TableHead>
                      <TableHead>{t('arch.audit.result')}</TableHead>
                      <TableHead>{t('arch.audit.violations')}</TableHead>
                      <TableHead>{t('arch.audit.delta')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.recent.map((c) => (
                      <TableRow key={c.checkId}>
                        <TableCell className="text-10 text-neutral-500">{formatStamp(c.at)}</TableCell>
                        <TableCell className="text-11">
                          {t(`arch.audit.trigger.${c.trigger}` as never)}
                        </TableCell>
                        <TableCell className="text-11">
                          {t(`arch.audit.scope.${c.scopeKind}` as never)}
                        </TableCell>
                        <TableCell>
                          <Badge variant={c.blocked ? 'warning' : 'skill'}>
                            {c.blocked ? t('arch.audit.blocked') : t('arch.audit.passed')}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-11">{c.violations}</TableCell>
                        <TableCell className="text-10 text-neutral-400">
                          {c.resolved === null
                            ? '-'
                            : `${t('arch.audit.resolved')} ${c.resolved} · ${t('arch.audit.stillOpen')} ${c.stillOpen ?? 0} · ${t('arch.audit.newViolations')} ${c.newViolations ?? 0}`}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </>
          )
        ) : null}
      </CardContent>
    </Card>
  );
}
