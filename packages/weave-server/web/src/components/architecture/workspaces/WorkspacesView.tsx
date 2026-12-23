import { useMemo, useRef, useState, type ReactNode } from 'react';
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
  const [compare, setCompare] = useState<{ key: string; value: ArchitectureWorkspaceCompare } | null>(null);
  const [preview, setPreview] = useState<{ key: string; value: ArchitectureMergePreview } | null>(null);
  const [comparing, setComparing] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const compareSeq = useRef(0);
  const previewSeq = useRef(0);
  const compareKey = `${a}\u0000${b}`;

  const resetResults = () => {
    compareSeq.current += 1;
    previewSeq.current += 1;
    setCompare(null);
    setPreview(null);
    setComparing(false);
    setPreviewing(false);
  };
  const changeA = (value: string) => {
    resetResults();
    setA(value);
  };
  const changeB = (value: string) => {
    resetResults();
    setB(value);
  };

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
      resetResults();
      show('success', t('arch.workspaces.reindex'));
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    },
    onError: (e) => show('error', e instanceof Error ? e.message : String(e)),
  });

  const runCompare = async () => {
    const key = compareKey;
    const seq = ++compareSeq.current;
    setComparing(true);
    try {
      const result = await api.compareArchitectureWorkspaces(projectId, {
        a: { workspaceId: a },
        b: { workspaceId: b },
        includeRules: true,
      });
      if (seq === compareSeq.current) setCompare({ key, value: result });
    } catch (e) {
      if (seq === compareSeq.current) show('error', e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === compareSeq.current) setComparing(false);
    }
  };
  const runPreview = async () => {
    const key = compareKey;
    const seq = ++previewSeq.current;
    setPreviewing(true);
    try {
      const result = await api.mergePreviewArchitecture(projectId, {
        target: { workspaceId: a },
        source: { workspaceId: b },
      });
      if (seq === previewSeq.current) setPreview({ key, value: result });
    } catch (e) {
      if (seq === previewSeq.current) show('error', e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === previewSeq.current) setPreviewing(false);
    }
  };
  const currentCompare = compare?.key === compareKey ? compare.value : null;
  const currentPreview = preview?.key === compareKey ? preview.value : null;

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
              <Combobox value={a} options={options} onChange={changeA} />
            </div>
            <div className="min-w-[180px]">
              <div className="mb-1 text-11 text-neutral-500">{t('arch.workspaces.b')}</div>
              <Combobox value={b} options={options} onChange={changeB} />
            </div>
            <Button size="sm" disabled={comparing} onClick={() => void runCompare()}>{comparing ? t('arch.map.loading') : t('arch.workspaces.compare')}</Button>
            <Button size="sm" variant="outline" disabled={previewing} onClick={() => void runPreview()}>{previewing ? t('arch.map.loading') : t('arch.workspaces.mergePreview')}</Button>
          </div>
          <p className="text-11 text-neutral-500">{t('arch.workspaces.selectHint')}</p>
          {currentCompare && (
            <div className={mobile ? 'space-y-3' : 'grid grid-cols-2 gap-3'}>
              <p className="col-span-full text-10 text-neutral-500">{currentCompare.a.workspaceId} ({currentCompare.a.snapshotId?.slice(0, 8) ?? '-'}) → {currentCompare.b.workspaceId} ({currentCompare.b.snapshotId?.slice(0, 8) ?? '-'})</p>
              <DiffSection title={t('arch.workspaces.files')}>
                <div>{t('arch.workspaces.added')}: {currentCompare.diff.files.added.map((f) => f.filePath).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.modified')}: {currentCompare.diff.files.modified.map((f) => f.filePath).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.removed')}: {currentCompare.diff.files.removed.map((f) => f.filePath).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.renamed')}: {currentCompare.diff.files.renamed.map((f) => `${f.from} -> ${f.to}`).join(', ') || '-'}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.symbols')}>
                <div>{t('arch.workspaces.added')}: {currentCompare.diff.symbols.added.map((s) => s.name).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.modified')}: {currentCompare.diff.symbols.changed.map((s) => `${s.key} (${s.identityQuality})`).join(', ') || '-'}</div>
                <div>{t('arch.workspaces.removed')}: {currentCompare.diff.symbols.removed.map((s) => s.name).join(', ') || '-'}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.edges')}>
                <div>{t('arch.workspaces.added')}: {currentCompare.diff.edges.added.length}; {t('arch.workspaces.removed')}: {currentCompare.diff.edges.removed.length}; {t('arch.workspaces.modified')}: {currentCompare.diff.edges.changed.length}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.modules')}>
                <div>{currentCompare.diff.modules.changed.join(', ') || '-'}</div>
              </DiffSection>
              <DiffSection title={t('arch.workspaces.rules')}>
                <div>{t('arch.workspaces.added')}: {currentCompare.diff.rules.newViolations.length}; {t('arch.workspaces.removed')}: {currentCompare.diff.rules.resolvedViolations.length}</div>
              </DiffSection>
              {currentCompare.diff.risks.items.length > 0 && (
                <DiffSection title={t('arch.workspaces.risks')}>
                  {currentCompare.diff.risks.items.map((r, i) => (
                    <div key={i} className="break-all">{r.severity}: {r.description}</div>
                  ))}
                </DiffSection>
              )}
              {currentCompare.diff.files.added.length + currentCompare.diff.files.removed.length + currentCompare.diff.files.modified.length + currentCompare.diff.files.renamed.length === 0 &&
                currentCompare.diff.symbols.added.length + currentCompare.diff.symbols.removed.length + currentCompare.diff.symbols.changed.length === 0 &&
                currentCompare.diff.edges.added.length + currentCompare.diff.edges.removed.length + currentCompare.diff.edges.changed.length === 0 && (
                  <p className="text-xs text-neutral-500">{t('arch.workspaces.emptyDiff')}</p>
                )}
              <p className="text-10 text-neutral-500">
                {t('arch.workspaces.identityQuality')}: {currentCompare.identityQuality.uncertain ? 'uncertain' : 'stable'}
              </p>
            </div>
          )}
          {currentPreview && (
            <div className="space-y-1">
              <h4 className="text-xs font-semibold text-neutral-200">{t('arch.workspaces.risks')}</h4>
              {currentPreview.mergedRisks.length === 0 ? (
                <p className="text-11 text-neutral-500">{t('arch.workspaces.noRisks')}</p>
              ) : (
                currentPreview.mergedRisks.map((r, i) => (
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
