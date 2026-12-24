import { useQueryClient } from '@tanstack/react-query';
import { api, type ArchitectureOverviewResponse, type ArchitectureStatusResponse } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';
import { useToast } from '@/components/Toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CopyPathButton } from '@/components/ui/copy-button';
import { formatEtaSeconds, formatMetricValue } from './architecture-model';
import { ArchitectureEmptyState } from './states/ArchitectureStates';
import { SemanticReviewTrigger } from './SemanticReviewTrigger';
import { HealthPanel } from './health/HealthPanel';
import { AuditOutcomesPanel } from './health/AuditOutcomesPanel';
import { RuntimeEvidencePanel } from './runtime/RuntimeEvidencePanel';
import { useArchitectureProviders } from './use-architecture-queries';

function MetricCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-1 p-3">
        <span className="text-11 text-neutral-500">{label}</span>
        <span className="text-lg font-semibold text-neutral-100">{value}</span>
        {sub && <span className="text-10 text-neutral-500">{sub}</span>}
      </CardContent>
    </Card>
  );
}

export function OverviewView({
  projectId,
  overview,
  status,
  reindexing,
  onReindex,
}: {
  projectId: number;
  overview: ArchitectureOverviewResponse;
  status?: ArchitectureStatusResponse | null;
  reindexing: boolean;
  onReindex: (mode: 'incremental' | 'full') => void;
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const counts = overview.counts;
  const health = overview.health;
  const coverage = overview.coverage;
  const providersQuery = useArchitectureProviders(projectId);
  const providers = providersQuery.data?.providers ?? overview.providers;
  const discovery = providersQuery.data?.discovery;
  const installDir = providersQuery.data?.installDir ?? providersQuery.data?.installPrefix;
  const projectLanguages = new Set(overview.languages.map((item) => item.language));
  const projectCoverage = coverage.filter((c) => projectLanguages.has(c.language));
  const covered = projectCoverage.filter((c) => c.status === 'available' || c.status === 'degraded').length;
  const coverageLabel = projectCoverage.length ? `${covered}/${projectCoverage.length}` : 'N/A';
  const statusLabel = overview.baseline?.status ?? overview.state;

  const rescan = async () => {
    try {
      await api.rescanArchitectureProviders(projectId);
      void queryClient.invalidateQueries({ queryKey: ['architecture', 'providers', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['architecture', 'overview', projectId] });
    } catch (e) {
      show('error', e instanceof Error ? e.message : String(e));
    }
  };

  if (!overview.indexed) {
    return (
      <ArchitectureEmptyState
        onReindex={() => onReindex('incremental')}
        pending={reindexing}
        progress={overview.progress}
      />
    );
  }
  const progressPercent = overview.state === 'indexing' ? overview.progress?.percent ?? null : null;
  const progressEta = formatEtaSeconds(overview.progress?.etaSeconds ?? null);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={statusLabel === 'ready' ? 'skill' : statusLabel === 'failed' ? 'warning' : 'default'}>
          {t(`arch.status.${(statusLabel as 'ready' | 'partial' | 'failed' | 'indexing' | 'empty') ?? 'empty'}`)}
        </Badge>
        {overview.baseline?.stale && <Badge variant="warning">{t('arch.stale')}</Badge>}
        <span className="text-11 text-neutral-500">{overview.baseline?.completedAt ? formatStamp(overview.baseline.completedAt) : ''}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SemanticReviewTrigger projectId={projectId} />
          <Button size="sm" variant="outline" onClick={() => onReindex('incremental')} disabled={reindexing}>
            {reindexing ? t('arch.indexing') : t('arch.reindex')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => onReindex('full')} disabled={reindexing}>
            {t('arch.reindexFull')}
          </Button>
        </div>
      </div>

      {overview.state === 'indexing' && (
        <div className="flex items-center gap-2 rounded-md border border-edge/[0.08] px-2 py-1.5">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-neutral-800">
            <div
              className="h-full rounded-full bg-sky-500 transition-[width] duration-500"
              style={{ width: `${progressPercent ?? 0}%` }}
            />
          </div>
          <span className="shrink-0 text-10 text-neutral-400">
            {progressPercent === null
              ? t('arch.progress.discovering')
              : progressEta
                ? t('arch.progress.summary', { percent: progressPercent, eta: progressEta })
                : t('arch.progress.summaryNoEta', { percent: progressPercent })}
          </span>
        </div>
      )}

      {overview.warnings.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {overview.warnings.map((w) => (
            <Badge key={w} variant="warning">{w}</Badge>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-5">
        <MetricCard label={t('arch.metric.files')} value={formatMetricValue(counts.files)} />
        <MetricCard label={t('arch.metric.packages')} value={formatMetricValue(counts.packages)} />
        <MetricCard label={t('arch.metric.modules')} value={counts.modules === null ? 'N/A' : formatMetricValue(counts.modules)} />
        <MetricCard label={t('arch.metric.symbols')} value={formatMetricValue(counts.symbols)} />
        <MetricCard label={t('arch.metric.edges')} value={formatMetricValue(counts.edges)} />
        <MetricCard label={t('arch.metric.rules')} value={counts.rules === null ? 'N/A' : formatMetricValue(counts.rules)} />
        <MetricCard label={t('arch.metric.proposals')} value={counts.proposals === null ? 'N/A' : formatMetricValue(counts.proposals)} />
        <MetricCard label={t('arch.metric.coverage')} value={coverageLabel} />
        <MetricCard label={t('arch.metric.unresolvedEdges')} value={formatMetricValue(counts.unresolvedEdges)} />
        <MetricCard label={t('arch.metric.parseFailures')} value={formatMetricValue(counts.parseFailures)} />
      </div>

      {status && (
        <details className="rounded-lg border border-edge/[0.08] bg-neutral-900/30 px-3 py-2 text-11 text-neutral-400">
          <summary className="cursor-pointer select-none text-xs font-medium text-neutral-300">{t('arch.status.stats')}</summary>
          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 md:grid-cols-4">
            <span>{t('arch.metric.files')}: {formatMetricValue(status.index.stats.filesParsed)} parsed / {formatMetricValue(status.index.stats.filesFailed)} failed</span>
            <span>reused: {formatMetricValue(status.index.stats.filesReused)}</span>
            <span>cache hits: {formatMetricValue(status.index.stats.cacheHits)}</span>
            <span>duration: {formatMetricValue(status.index.stats.durationMs)} ms</span>
            <span>peak RSS: {(status.index.stats.peakRssBytes / 1048576).toFixed(1)} MB</span>
            <span>files: {formatMetricValue(status.index.stats.filesDiscovered)}/{formatMetricValue(status.index.stats.filesIndexed)}</span>
            <span>limit: {formatMetricValue(status.limits.maxIndexFiles)} files / {formatMetricValue(status.limits.maxIndexFileBytes)} bytes</span>
            <span className="break-all">cache: {status.cache.path} ({formatMetricValue(status.cache.dbBytes)} B)</span>
            <span>analysis cache: {formatMetricValue(status.cache.analysisCacheBytes)} / {formatMetricValue(status.cache.analysisCacheMaxBytes)}</span>
          </div>
          {status.index.degradedReasons.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {status.index.degradedReasons.map((reason) => (
                <Badge key={reason} variant="warning">{reason}</Badge>
              ))}
            </div>
          )}
        </details>
      )}

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>{t('arch.health')}</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-2 gap-2 text-xs">
            <div>{t('arch.health.cycles')}: {health?.cycleCount === null || health?.cycleCount === undefined ? 'N/A' : health.cycleCount}</div>
            <div>{t('arch.health.violations')}: {health?.violationCount === null || health?.violationCount === undefined ? 'N/A' : health.violationCount}</div>
            <div>{t('arch.health.critical')}: {health?.criticalViolations === null || health?.criticalViolations === undefined ? 'N/A' : health.criticalViolations}</div>
            <div>{t('arch.health.pending')}: {health?.pendingProposals ?? 0}</div>
            <div>{t('arch.health.staleKnowledge')}: {health?.staleKnowledge ?? 0}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t('arch.providers')}</CardTitle>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void rescan()}>
              {t('arch.provider.rescan')}
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {installDir && (
              <div className="break-all text-11 text-neutral-500">
                {t('arch.provider.installDir')}: <span className="font-mono">{installDir}</span>
              </div>
            )}
            {discovery && (
              <div className="break-all text-11 text-neutral-500">
                {t('arch.provider.discovery')}: {discovery.sources.join(', ')} · {discovery.durationMs}ms
              </div>
            )}
            {providers.length === 0 ? (
              <p className="text-xs text-neutral-500">{t('arch.provider.none')}</p>
            ) : (
              <div className="space-y-2">
                {providers.map((p) => (
                  <details key={p.id} className="rounded border border-edge/[0.08] px-2 py-1 text-xs">
                    <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                      <span className="font-medium text-neutral-200">{p.id}@{p.version}</span>
                      <Badge variant={p.status === 'available' ? 'skill' : p.status === 'degraded' ? 'warning' : 'other'}>{p.status}</Badge>
                      {typeof p.activeLeaseCount === 'number' && p.activeLeaseCount > 0 && (
                        <span className="text-11 text-neutral-500">{t('arch.provider.leases')}: {p.activeLeaseCount}</span>
                      )}
                      <span className="truncate text-11 text-neutral-500">{p.packageDisplayPath}</span>
                    </summary>
                    <div className="mt-1 space-y-0.5 break-all text-11 text-neutral-400">
                      <div>source: {p.source}{p.analysisLevel ? ` · ${p.analysisLevel}` : ''}{p.protocolVersion != null ? ` · protocol ${p.protocolVersion}` : ''}</div>
                      {p.languages.length > 0 && <div>languages: {p.languages.join(', ')}</div>}
                      {p.extensions.length > 0 && <div>extensions: {p.extensions.join(', ')}</div>}
                      {p.shadowed && p.shadowed.length > 0 && <div>shadowed: {p.shadowed.join(', ')}</div>}
                      {p.lastError && <div className="text-amber-400">error: {p.lastError}</div>}
                      {p.reasons.map((r) => <div key={r.code} className="text-amber-400">{r.code}: {r.message}</div>)}
                    </div>
                  </details>
                ))}
              </div>
            )}
            <div className="space-y-1 pt-1">
              {coverage.map((c) => (
                <div key={c.language} className="flex flex-wrap items-center gap-2 text-11 text-neutral-400">
                  <span className="font-medium text-neutral-300">{c.language}</span>
                  <Badge variant={c.status === 'available' ? 'skill' : c.status === 'degraded' ? 'warning' : 'warning'}>{c.status}</Badge>
                  {c.providerId && <span>{c.providerId}</span>}
                  {c.reason && <span>{c.reason}</span>}
                  {c.installCommand && (
                    <span className="flex items-center gap-1 break-all font-mono text-10 text-neutral-500">
                      {c.installCommand}
                      <CopyPathButton path={c.installCommand} label="arch.copyCommand" />
                    </span>
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>

      <AuditOutcomesPanel projectId={projectId} />
      <RuntimeEvidencePanel projectId={projectId} />
      <HealthPanel projectId={projectId} />

      {overview.languages.length > 0 && (
        <Card>
          <CardHeader><CardTitle>{t('arch.coverage.language')}</CardTitle></CardHeader>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('arch.coverage.language')}</TableHead>
                  <TableHead>{t('arch.metric.files')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {overview.languages.map((l) => (
                  <TableRow key={l.language}>
                    <TableCell>{l.language}</TableCell>
                    <TableCell>{l.files}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
