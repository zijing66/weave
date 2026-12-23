import { useMemo, useState, type ReactNode } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ArchitectureWorkspaceCompare, type ArchitectureMergePreview } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { useToast } from '@/components/Toast';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { SkeletonRows } from '@/components/ui/skeleton';

function DiffSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <h4 className="text-xs font-semibold text-neutral-200">{title}</h4>
      <div className="space-y-1 text-11 text-neutral-400">{children}</div>
    </div>
  );
}

export function WorkspacesView({ projectId }: { projectId: number }) {
  const t = useT();
  const { layout } = useUiMode();
  const mobile = layout === 'mobile';
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [a, setA] = useState('baseline');
  const [b, setB] = useState('baseline');
  const [compare, setCompare] = useState<ArchitectureWorkspaceCompare | null>(null);
  const [preview, setPreview] = useState<ArchitectureMergePreview | null>(null);

  const workspaces = useQuery({
    queryKey: ['architecture', 'workspaces', projectId],
    queryFn: ({ signal }) => api.listArchitectureWorkspaces(projectId, false, signal),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const options = useMemo(
    () =>
      (workspaces.data?.workspaces ?? []).map((w) => ({
        value: w.workspaceId,
        label: w.workspaceId === 'baseline' ? t('arch.workspaces.baseline') : `${w.workspaceId} (${w.state})`,
      })),
    [workspaces.data, t],
  );

  const reindex = useMutation({
    mutationFn: (workspaceId: string) => api.reindexArchitectureWorkspace(projectId, workspaceId),
    onSuccess: () => {
      show('success', t('arch.workspaces.reindex'));
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    },
    onError: (e) => show('error', e instanceof Error ? e.message : String(e)),
  });

  const runCompare = async () => {
    try {
      const result = await api.compareArchitectureWorkspaces(projectId, {
        a: { workspaceId: a },
        b: { workspaceId: b },
        includeRules: true,
      });
      setCompare(result);
    } catch (e) {
      show('error', e instanceof Error ? e.message : String(e));
    }
  };
  const runPreview = async () => {
    try {
      const result = await api.mergePreviewArchitecture(projectId, {
        target: { workspaceId: a },
        source: { workspaceId: b },
      });
      setPreview(result);
    } catch (e) {
      show('error', e instanceof Error ? e.message : String(e));
    }
  };

  if (workspaces.error && !workspaces.data) {
    return (
      <Card>
        <CardContent className="p-3 text-xs text-red-400">
          {t('arch.workspaces.loadFailed')}: {String(workspaces.error)}
        </CardContent>
      </Card>
    );
  }

  const list = workspaces.data?.workspaces ?? [];
  const workspacesLoading = workspaces.isLoading && !workspaces.data;
  return (
    <div className="space-y-3">
      <Card>
        <CardHeader><CardTitle>{t('arch.workspaces.title')}</CardTitle></CardHeader>
        <CardContent className="space-y-2 p-0">
          {workspacesLoading ? (
            <SkeletonRows rows={4} className="p-0" />
          ) : list.length === 0 ? (
            <p className="p-3 text-xs text-neutral-500">{t('arch.workspaces.empty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Workspace</TableHead>
                    <TableHead>{t('arch.workspaces.path')}</TableHead>
                    <TableHead>{t('arch.workspaces.branch')}</TableHead>
                    <TableHead>{t('arch.workspaces.state')}</TableHead>
                    <TableHead>{t('arch.workspaces.snapshot')}</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((w) => (
                    <TableRow key={w.workspaceId}>
                      <TableCell className="break-all text-xs">{w.workspaceId}</TableCell>
                      <TableCell className="break-all text-11">{w.path}</TableCell>
                      <TableCell className="break-all text-11">{w.branch ?? '-'}</TableCell>
                      <TableCell><Badge variant={w.state === 'active' ? 'skill' : 'warning'}>{w.state}</Badge></TableCell>
                      <TableCell className="break-all text-10">{w.activeSnapshotId ?? '-'}</TableCell>
                      <TableCell>
                        <Button size="sm" variant="outline" onClick={() => reindex.mutate(w.workspaceId)} disabled={reindex.isPending}>
                          {t('arch.workspaces.reindex')}
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>{t('arch.workspaces.compareTitle')}</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[180px]">
              <div className="mb-1 text-11 text-neutral-500">{t('arch.workspaces.a')}</div>
              <Combobox value={a} options={options} onChange={setA} />
            </div>
            <div className="min-w-[180px]">
              <div className="mb-1 text-11 text-neutral-500">{t('arch.workspaces.b')}</div>
              <Combobox value={b} options={options} onChange={setB} />
            </div>
            <Button size="sm" onClick={() => void runCompare()}>{t('arch.workspaces.compare')}</Button>
            <Button size="sm" variant="outline" onClick={() => void runPreview()}>{t('arch.workspaces.mergePreview')}</Button>
          </div>
          <p className="text-11 text-neutral-500">{t('arch.workspaces.selectHint')}</p>
          {compare && (
            <div className={mobile ? 'space-y-3' : 'grid grid-cols-2 gap-3'}>
              <DiffSection title={t('arch.workspaces.files')}>
                <div>{t('arch.workspaces.added')}: {compare.diff.files.added.map((f) => f.filePath).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.modified')}: {compare.diff.files.modified.map((f) => f.filePath).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.removed')}: {compare.diff.files.removed.map((f) => f.filePath).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.renamed')}: {compare.diff.files.renamed.map((f) => `${f.from} -> ${f.to}`).join(', ') || '-'}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.symbols')}>
                <div>{t('arch.workspaces.added')}: {compare.diff.symbols.added.map((s) => s.name).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.modified')}: {compare.diff.symbols.changed.map((s) => `${s.key} (${s.identityQuality})`).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.removed')}: {compare.diff.symbols.removed.map((s) => s.name).join(', ') || '-'}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.edges')}>
                <div>{t('arch.workspaces.added')}: {compare.diff.edges.added.length}; {t('arch.workspaces.removed')}: {compare.diff.edges.removed.length}; {t('arch.workspaces.modified')}: {compare.diff.edges.changed.length}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.modules')}>
                <div>{compare.diff.modules.changed.join(', ') || '-'}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.rules')}>
                <div>{t('arch.workspaces.added')}: {compare.diff.rules.newViolations.length}; {t('arch.workspaces.removed')}: {compare.diff.rules.resolvedViolations.length}</div>
              </DiffSection>
              {compare.diff.risks.items.length > 0 && (
                <DiffSection title={t('arch.workspaces.risks')}>
                  {compare.diff.risks.items.map((r, i) => (
                    <div key={i} className="break-all">{r.severity}: {r.description}</div>
                  ))}
                </DiffSection>
              )}
              {compare.diff.files.added.length + compare.diff.files.removed.length + compare.diff.files.modified.length + compare.diff.files.renamed.length === 0 &&
                compare.diff.symbols.added.length + compare.diff.symbols.removed.length + compare.diff.symbols.changed.length === 0 &&
                compare.diff.edges.added.length + compare.diff.edges.removed.length + compare.diff.edges.changed.length === 0 && (
                  <p className="text-xs text-neutral-500">{t('arch.workspaces.emptyDiff')}</p>
                )}
              <p className="text-10 text-neutral-500">
                {t('arch.workspaces.identityQuality')}: {compare.identityQuality.uncertain ? 'uncertain' : 'stable'}
              </p>
            </div>
          )}
          {preview && (
            <div className="space-y-1">
              <h4 className="text-xs font-semibold text-neutral-200">{t('arch.workspaces.risks')}</h4>
              {preview.mergedRisks.length === 0 ? (
                <p className="text-11 text-neutral-500">{t('arch.workspaces.noRisks')}</p>
              ) : (
                preview.mergedRisks.map((r, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2 text-11 text-neutral-300">
                    <Badge variant={r.severity === 'critical' || r.severity === 'error' ? 'warning' : 'default'}>{r.kind}</Badge>
                    <span className="break-all">{r.description}</span>
                    <span className="text-10 text-neutral-500">{(r.confidence * 100).toFixed(0)}%</span>
                  </div>
                ))
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
