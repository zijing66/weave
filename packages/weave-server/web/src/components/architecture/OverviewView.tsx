import { useState } from 'react';
import type { Harness } from '@weavecode/core/harness';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type ArchitectureManagedToolInfo,
  type ArchitectureOverviewResponse,
  type ArchitectureStatusResponse,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';
import { useToast } from '@/components/Toast';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { CopyPathButton } from '@/components/ui/copy-button';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { formatEtaSeconds, formatMetricValue } from './architecture-model';
import { ArchitectureEmptyState } from './states/ArchitectureStates';
import { SemanticReviewTrigger } from './SemanticReviewTrigger';
import { HealthPanel } from './health/HealthPanel';
import { AuditOutcomesPanel } from './health/AuditOutcomesPanel';
import { RuntimeEvidencePanel } from './runtime/RuntimeEvidencePanel';
import { useArchitectureProviders, architectureKeys } from './use-architecture-queries';
import { projectMcpKey } from '@/components/app-shell/use-dashboard-data';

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
  mcpHarnesses,
}: {
  projectId: number;
  overview: ArchitectureOverviewResponse;
  status?: ArchitectureStatusResponse | null;
  reindexing: boolean;
  onReindex: (mode: 'incremental' | 'full') => void;
  mcpHarnesses: Harness[];
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [installing, setInstalling] = useState(false);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [toolConfirm, setToolConfirm] = useState<
    | {
        kind: 'install';
        providerId: string;
        bin: string;
        version: string;
        url: string;
        license?: string;
        checksum: string;
      }
    | { kind: 'uninstall'; providerId: string; bin: string; version: string }
    | null
  >(null);
  const mcpQuery = useQuery({
    queryKey: projectMcpKey(projectId),
    queryFn: () => api.listMcp(projectId),
    staleTime: 0,
    retry: false,
  });
  const archMcpRows = (mcpQuery.data ?? []).filter((row) => row.key === 'weave-architecture' && row.scope === 'project');
  const enabledRows = archMcpRows.filter((row) => row.effective);
  const enabledHarnesses = new Set(enabledRows.map((row) => row.harness));
  const mcpChecked = enabledRows.length > 0;
  const installedCount = mcpHarnesses.filter((harness) => enabledHarnesses.has(harness)).length;
  const counts = overview.counts;
  const health = overview.health;
  const providersQuery = useArchitectureProviders(projectId);
  const providers = providersQuery.data?.providers ?? overview.providers;
  const coverage = providersQuery.data?.coverage ?? overview.coverage;
  const discovery = providersQuery.data?.discovery;
  const installDir = providersQuery.data?.installDir ?? providersQuery.data?.installPrefix;
  const installMode = providersQuery.data?.installMode;
  const recommended = providersQuery.data?.recommended ?? [];
  const hasUsableProvider =
    providers.some(
      (p) => p.source !== 'builtin' && (p.status === 'available' || p.status === 'degraded'),
    ) ||
    coverage.some(
      (c) =>
        c.providerId &&
        c.providerId !== 'builtin-document' &&
        (c.status === 'available' || c.status === 'degraded'),
    );
  const missingInstallLanguages = [...new Set(
    coverage
      .filter((c) => (c.status === 'missing' || c.status === 'incompatible' || c.status === 'error') && c.installCommand)
      .map((c) => c.language),
  )];
  const reinstallLanguages = [...new Set(
    providers
      .filter((p) => p.source !== 'builtin' && recommended.some((option) => option.package === p.packageName))
      .flatMap((p) => p.languages)
      .filter((language) => recommended.some((option) => option.languages.includes(language))),
  )];
  const projectLanguages = new Set(overview.languages.map((item) => item.language));
  const filesByLanguage = new Map(
    overview.languages.map((item) => [item.language.toLowerCase(), Number(item.files) || 0]),
  );
  const hasInstallCommand = coverage.some((c) => Boolean(c.installCommand));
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

  const installProviders = async (languages: string[], reinstall = false) => {
    if (languages.length === 0 || installing) return;
    setInstalling(true);
    try {
      const result = await api.installArchitectureProviders(projectId, languages);
      queryClient.setQueryData(architectureKeys.providers(projectId), result);
      show(
        'success',
        t(reinstall ? 'arch.provider.reinstalled' : 'arch.provider.installed', {
          packages: (result.installResult?.installed ?? languages).join(', '),
        }),
      );
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    } catch (e) {
      show('error', `${t('arch.provider.installFailed')}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setInstalling(false);
    }
  };

  const runToolAction = async (target: NonNullable<typeof toolConfirm>) => {
    if (installing) return;
    setInstalling(true);
    try {
      if (target.kind === 'install') {
        const result = await api.installArchitectureProviderTool(projectId, {
          bin: target.bin,
          providerId: target.providerId,
          allowDownload: true,
        });
        queryClient.setQueryData(architectureKeys.providers(projectId), result);
        show('success', t('arch.provider.toolInstallDone', { bin: target.bin, version: target.version }));
      } else {
        const result = await api.uninstallArchitectureProviderTool(projectId, {
          bin: target.bin,
          providerId: target.providerId,
        });
        queryClient.setQueryData(architectureKeys.providers(projectId), result);
        show('success', t('arch.provider.toolUninstalled', { bin: target.bin }));
      }
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    } catch (e) {
      const key = target.kind === 'install' ? 'arch.provider.toolInstallFailed' : 'arch.provider.toolUninstallFailed';
      show('error', `${t(key)}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setInstalling(false);
      setToolConfirm(null);
    }
  };

  const toggleArchitectureMcp = async (next: boolean) => {
    if (mcpBusy) return;
    if (next && mcpHarnesses.length === 0) return;
    setMcpBusy(true);
    try {
      if (next) {
        for (const harness of mcpHarnesses) {
          const row = archMcpRows.find((r) => r.harness === harness);
          if (!row) {
            await api.installBuiltinMcp(projectId, 'weave-architecture', harness);
          } else if (row.enable !== null && !row.effective) {
            await api.putMcpEnable(projectId, 'weave-architecture', 'on', harness);
          }
        }
      } else {
        for (const row of archMcpRows) {
          if (row.enable !== null) {
            await api.putMcpEnable(projectId, 'weave-architecture', 'off', row.harness);
            continue;
          }
          const res = await api.uninstall(projectId, {
            category: 'mcp',
            name: 'weave-architecture',
            scope: 'project',
            harness: row.harness,
          });
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            let message = body;
            try {
              const parsed = JSON.parse(body) as { error?: unknown };
              if (typeof parsed.error === 'string') message = parsed.error;
            } catch {
              /* non-JSON error body */
            }
            throw new Error(message || `HTTP ${res.status}`);
          }
        }
      }
      show('success', t(next ? 'arch.mcp.installed' : 'arch.mcp.removed'));
    } catch (e) {
      show('error', e instanceof Error ? e.message : String(e));
    } finally {
      setMcpBusy(false);
      await queryClient.invalidateQueries({ queryKey: projectMcpKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    }
  };

  const mcpStatus =
    mcpHarnesses.length === 0
      ? mcpChecked
        ? t('arch.mcp.label')
        : t('arch.mcp.unsupported')
      : t('arch.mcp.status', { installed: installedCount, total: mcpHarnesses.length });
  const mcpCard = (
    <Card>
      <CardHeader>
        <CardTitle>{t('arch.mcp.title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex items-start gap-2">
        <div className="pt-0.5">
          <Switch
            checked={mcpChecked}
            disabled={mcpBusy || (mcpHarnesses.length === 0 && !mcpChecked)}
            onChange={(next) => void toggleArchitectureMcp(next)}
            title={t('arch.mcp.desc')}
          />
        </div>
        <div className="min-w-0 space-y-1">
          <div className="text-11 text-neutral-300">{t('arch.mcp.label')}</div>
          <div className="text-10 text-neutral-500">{mcpBusy ? t('arch.provider.installing') : mcpStatus}</div>
        </div>
      </CardContent>
    </Card>
  );

  const providerCard = (
    <Card>
      <CardHeader>
        <CardTitle>{t('arch.providers')}</CardTitle>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {missingInstallLanguages.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={installing}
              onClick={() => void installProviders(missingInstallLanguages)}
            >
              {installing ? t('arch.provider.installing') : t('arch.provider.installAll')}
            </Button>
          )}
          {reinstallLanguages.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={installing}
              onClick={() => void installProviders(reinstallLanguages, true)}
            >
              {installing ? t('arch.provider.installing') : t('arch.provider.reinstallAll')}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => void rescan()}>
            {t('arch.provider.rescan')}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        {installDir && (
          <div className="break-all text-11 text-neutral-500">
            {t('arch.provider.installDir')}: <span className="font-mono">{installDir}</span>
            {installMode && (
              <span className="ml-2">
                · {installMode === 'workspace' ? t('arch.provider.installModeWorkspace') : t('arch.provider.installModeRegistry')}
              </span>
            )}
          </div>
        )}
        {discovery && (
          <div className="break-all text-11 text-neutral-500">
            {t('arch.provider.discovery')}: {discovery.sources.join(', ')} · {discovery.durationMs}ms
          </div>
        )}
        {!hasUsableProvider && (
          <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-11 text-amber-300">
            {t('arch.provider.required')}
          </div>
        )}
        {!hasUsableProvider && missingInstallLanguages.length === 0 && recommended.length > 0 && (
          <div className="flex max-h-28 flex-wrap items-center gap-1 overflow-y-auto pt-1">
            {recommended.map((option) => (
              <Button
                key={option.package}
                size="sm"
                variant="outline"
                disabled={installing}
                onClick={() => void installProviders(option.languages)}
              >
                {installing ? t('arch.provider.installing') : t('arch.provider.installRecommended', { languages: option.languages.join(', ') })}
              </Button>
            ))}
          </div>
        )}
        {providers.length === 0 ? (
          <p className="text-xs text-neutral-500">{t('arch.provider.none')}</p>
        ) : (
          <div className="max-h-64 overflow-auto rounded border border-edge/[0.08]">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[28%]">{t('arch.provider.colProvider')}</TableHead>
                  <TableHead className="w-20">{t('arch.provider.colStatus')}</TableHead>
                  <TableHead className="w-[22%]">{t('arch.provider.colLanguages')}</TableHead>
                  <TableHead>{t('arch.provider.colDetails')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {providers.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="break-all text-11">
                      <div className="font-medium text-neutral-200">{p.id}@{p.version}</div>
                      {p.packageDisplayPath && (
                        <div className="truncate text-10 text-neutral-500" title={p.packageDisplayPath}>{p.packageDisplayPath}</div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Badge variant={p.status === 'available' ? 'skill' : p.status === 'degraded' ? 'warning' : 'other'}>{p.status}</Badge>
                    </TableCell>
                    <TableCell className="break-all text-11 text-neutral-300">
                      {p.languages.length > 0 ? p.languages.join(', ') : '-'}
                      {p.extensions.length > 0 && (
                        <div className="text-10 text-neutral-500">{p.extensions.join(' ')}</div>
                      )}
                    </TableCell>
                    <TableCell className="break-all text-10 text-neutral-400">
                      <div>
                        {p.source}
                        {p.analysisLevel ? ` · ${p.analysisLevel}` : ''}
                        {p.protocolVersion != null ? ` · protocol ${p.protocolVersion}` : ''}
                        {typeof p.activeLeaseCount === 'number' && p.activeLeaseCount > 0
                          ? ` · ${t('arch.provider.leases')}: ${p.activeLeaseCount}`
                          : ''}
                      </div>
                      {p.shadowed && p.shadowed.length > 0 && <div>shadowed: {p.shadowed.join(', ')}</div>}
                      {p.lastError && <div className="text-amber-400">error: {p.lastError}</div>}
                      {p.reasons.map((r) => <div key={r.code} className="text-amber-400">{r.code}: {r.message}</div>)}
                      {(p.managedTools ?? []).map((tool: ArchitectureManagedToolInfo) => (
                        <div key={`${tool.bin}@${tool.version}`} className="mt-1 rounded border border-edge/[0.08] px-2 py-1">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="font-mono text-10 text-neutral-300">{tool.bin}@{tool.version}</span>
                            <Badge variant={tool.installed ? 'skill' : 'warning'}>
                              {tool.installed
                                ? t('arch.provider.toolInstalled')
                                : tool.installedVersion
                                  ? t('arch.provider.toolUpgrade')
                                  : t('arch.provider.toolMissing')}
                            </Badge>
                            {!tool.installed && tool.platformSupported && tool.platformInfo?.url && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={installing}
                                onClick={() =>
                                  setToolConfirm({
                                    kind: 'install',
                                    providerId: p.id,
                                    bin: tool.bin,
                                    version: tool.version,
                                    url: tool.platformInfo!.url!,
                                    license: tool.license,
                                    checksum: tool.platformInfo!.sha256,
                                  })
                                }
                              >
                                {tool.installedVersion ? t('arch.provider.toolUpgrade') : t('arch.provider.toolInstall')}
                              </Button>
                            )}
                            {(tool.installed || tool.installedVersion) && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={installing}
                                onClick={() =>
                                  setToolConfirm({
                                    kind: 'uninstall',
                                    providerId: p.id,
                                    bin: tool.bin,
                                    version: tool.installedVersion ?? tool.version,
                                  })
                                }
                              >
                                {t('arch.provider.toolUninstall')}
                              </Button>
                            )}
                          </div>
                          {tool.license && (
                            <div className="text-10 text-neutral-500">
                              {t('arch.provider.toolLicense')}: {tool.license}
                            </div>
                          )}
                          {tool.installedVersion && !tool.installed && (
                            <div className="text-10 text-amber-400">
                              {t('arch.provider.toolUpgradeHint', {
                                from: tool.installedVersion,
                                to: tool.version,
                              })}
                            </div>
                          )}
                          {!tool.installed && !tool.installedVersion && !tool.platformInfo?.url && (
                            <div className="text-10 text-neutral-500">{t('arch.provider.toolCliHint')}</div>
                          )}
                        </div>
                      ))}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <div className="space-y-1 pt-1">
          <div className="text-11 font-medium text-neutral-400">{t('arch.provider.coverageTitle')}</div>
          <div className="max-h-48 overflow-auto rounded border border-edge/[0.08]">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[18%]">{t('arch.coverage.language')}</TableHead>
                  <TableHead className="w-20">{t('arch.coverage.status')}</TableHead>
                  <TableHead className="w-16">{t('arch.metric.files')}</TableHead>
                  <TableHead className="w-[18%]">{t('arch.coverage.provider')}</TableHead>
                  {hasInstallCommand && <TableHead>{t('arch.provider.colAction')}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {coverage.map((c) => (
                  <TableRow key={c.language}>
                    <TableCell className="break-all text-11 font-medium text-neutral-300">{c.language}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Badge variant={c.status === 'available' ? 'skill' : 'warning'}>{c.status}</Badge>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-11 text-neutral-400">
                      {formatMetricValue(filesByLanguage.get(c.language.toLowerCase()) ?? null)}
                    </TableCell>
                    <TableCell className="break-all text-11 text-neutral-400">
                      {c.providerId ?? '-'}
                      {c.reason && <div className="text-10">{c.reason}</div>}
                    </TableCell>
                    {hasInstallCommand && (
                      <TableCell className="text-10 text-neutral-400">
                        {c.installCommand ? (
                          <div className="flex flex-wrap items-center gap-1">
                            {c.status !== 'available' && c.status !== 'degraded' && (
                              <Button size="sm" variant="outline" disabled={installing} onClick={() => void installProviders([c.language])}>
                                {installing ? t('arch.provider.installing') : t('arch.provider.installAction')}
                              </Button>
                            )}
                            <span className="flex items-center gap-1 break-all font-mono text-10 text-neutral-500">
                              {c.installCommand}
                              <CopyPathButton path={c.installCommand} label="arch.copyCommand" />
                            </span>
                          </div>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
        <ConfirmDialog
          open={toolConfirm !== null}
          title={t(
            toolConfirm?.kind === 'uninstall'
              ? 'arch.provider.toolUninstallConfirmTitle'
              : 'arch.provider.toolConfirmTitle',
          )}
          message={
            toolConfirm
              ? toolConfirm.kind === 'install'
                ? t('arch.provider.toolConfirmMessage', {
                    bin: toolConfirm.bin,
                    version: toolConfirm.version,
                    source: toolConfirm.url,
                    license: toolConfirm.license ?? '-',
                    checksum: toolConfirm.checksum,
                  })
                : t('arch.provider.toolUninstallConfirmMessage', {
                    bin: toolConfirm.bin,
                    version: toolConfirm.version,
                  })
              : ''
          }
          confirmLabel={t(
            toolConfirm?.kind === 'uninstall'
              ? 'arch.provider.toolUninstallConfirmAction'
              : 'arch.provider.toolConfirmAction',
          )}
          onConfirm={() => {
            if (toolConfirm) void runToolAction(toolConfirm);
          }}
          onClose={() => setToolConfirm(null)}
        />
      </CardContent>
    </Card>
  );

  if (!overview.indexed) {
    return (
      <div className="space-y-3">
        <ArchitectureEmptyState
          onReindex={() => onReindex('incremental')}
          pending={reindexing}
          progress={overview.progress}
          disabled={!hasUsableProvider}
          providerRequired={!hasUsableProvider}
        />
        {mcpCard}
        {providerCard}
      </div>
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
          <Button size="sm" variant="outline" onClick={() => onReindex('incremental')} disabled={reindexing || !hasUsableProvider}>
            {reindexing ? t('arch.indexing') : t('arch.reindex')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => onReindex('full')} disabled={reindexing || !hasUsableProvider}>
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

      {mcpCard}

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
            <span className="break-all">cache: {status.cache.path} ({formatMetricValue(status.cache.dbBytes + (status.cache.cacheDbBytes ?? 0))} B)</span>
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

      <Card>
        <CardHeader>
          <CardTitle>{t('arch.health')}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
            <MetricCard label={t('arch.health.cycles')} value={formatMetricValue(health?.cycleCount ?? null)} />
            <MetricCard label={t('arch.health.violations')} value={formatMetricValue(health?.violationCount ?? null)} />
            <MetricCard label={t('arch.health.critical')} value={formatMetricValue(health?.criticalViolations ?? null)} />
            <MetricCard label={t('arch.health.pending')} value={formatMetricValue(health?.pendingProposals ?? 0)} />
            <MetricCard label={t('arch.health.staleKnowledge')} value={formatMetricValue(health?.staleKnowledge ?? 0)} />
          </div>
        </CardContent>
      </Card>

      {providerCard}

      <AuditOutcomesPanel projectId={projectId} />
      <RuntimeEvidencePanel projectId={projectId} />
      <HealthPanel projectId={projectId} />
    </div>
  );
}
