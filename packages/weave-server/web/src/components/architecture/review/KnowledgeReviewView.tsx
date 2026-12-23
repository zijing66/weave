import { useDeferredValue, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';
import { useUiMode } from '@/lib/ui-mode';
import { useToast } from '@/components/Toast';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { FieldHint } from '@/components/ui/field-hint';
import { SkeletonLines, SkeletonRows } from '@/components/ui/skeleton';
import {
  useArchitectureExceptions,
  useArchitectureProposal,
  useArchitectureReview,
  useArchitectureRules,
} from '../use-architecture-queries';
import { SemanticReviewTrigger } from '../SemanticReviewTrigger';
import { ReviewList } from './ReviewList';

type Decision = 'accept' | 'reject' | 'defer';

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function KnowledgeReviewView({ projectId, onOpenFile }: { projectId: number; onOpenFile?: (relPath: string) => void }) {
  const t = useT();
  const { layout } = useUiMode();
  const mobile = layout === 'mobile';
  const { show } = useToast();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('pending');
  const [type, setType] = useState('all');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ decision: Decision; proposalId: string; etag: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editRationale, setEditRationale] = useState('');
  const [excRuleId, setExcRuleId] = useState('');
  const [excFiles, setExcFiles] = useState('');
  const [excReason, setExcReason] = useState('');
  const [excExpires, setExcExpires] = useState('');

  const review = useArchitectureReview(projectId, status, type);
  const proposal = useArchitectureProposal(projectId, selectedId);
  const rules = useArchitectureRules(projectId);
  const exceptions = useArchitectureExceptions(projectId, true);
  const reviewItems = useMemo(
    () => (review.data?.pages ?? []).flatMap((page) => page.items),
    [review.data],
  );
  const items = useMemo(
    () => reviewItems.filter((it) => !deferredSearch.trim() || it.summary.toLowerCase().includes(deferredSearch.trim().toLowerCase()) || it.id.toLowerCase().includes(deferredSearch.trim().toLowerCase())),
    [reviewItems, deferredSearch],
  );
  const detail = proposal.data?.proposal;
  const currentValue = proposal.data?.currentValue ?? null;
  const etag = proposal.data?.etag ?? '';
  const changedKeys = currentValue && detail
    ? [...new Set([...Object.keys(currentValue), ...Object.keys(detail.proposedValue)])]
        .filter((key) => JSON.stringify(currentValue[key]) !== JSON.stringify(detail.proposedValue[key]))
        .sort()
    : [];

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['architecture'] });
  };

  const runDecision = async () => {
    if (!confirm) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.decideArchitectureProposal(projectId, confirm.proposalId, { decision: confirm.decision, etag: confirm.etag });
      show('success', t('common.save'));
      invalidate();
      if (confirm.decision !== 'accept') setSelectedId(null);
    } catch (err) {
      const msg = errorMessageOf(err);
      setActionError(/forbidden|project token/i.test(msg) ? `${t('arch.review.forbidden')}: ${msg}` : msg);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const selectProposal = (id: string) => {
    if (id !== selectedId) {
      setEditing(false);
      setEditId(null);
      setActionError(null);
    }
    setSelectedId(id);
  };

  const saveEdit = async () => {
    if (!editId || !detail || detail.id !== editId || selectedId !== editId) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.updateArchitectureProposal(projectId, editId, {
        title: editTitle,
        summary: editSummary,
        rationale: editRationale,
        etag: proposal.data?.etag ?? '',
      });
      setEditing(false);
      setEditId(null);
      invalidate();
    } catch (err) {
      setActionError(errorMessageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const grantException = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const files = excFiles.split(',').map((s) => s.trim()).filter(Boolean);
      await api.grantArchitectureException(projectId, {
        ruleId: excRuleId.trim(),
        scope: files.length ? { files } : {},
        reason: excReason.trim(),
        expiresAt: excExpires.trim() ? new Date(excExpires.trim()).toISOString() : null,
      });
      setExcFiles('');
      setExcReason('');
      setExcExpires('');
      invalidate();
    } catch (err) {
      const msg = errorMessageOf(err);
      setActionError(/forbidden|project token/i.test(msg) ? `${t('arch.review.forbidden')}: ${msg}` : msg);
    } finally {
      setBusy(false);
    }
  };

  const revokeException = async (id: string) => {
    setBusy(true);
    setActionError(null);
    try {
      await api.revokeArchitectureException(projectId, id);
      invalidate();
    } catch (err) {
      const msg = errorMessageOf(err);
      setActionError(/forbidden|project token/i.test(msg) ? `${t('arch.review.forbidden')}: ${msg}` : msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Combobox
          value={status}
          options={['pending', 'accepted', 'rejected', 'deferred', 'all'].map((v) => ({ value: v, label: t(`arch.review.decision.${v}` as never) }))}
          onChange={setStatus}
        />
        <Combobox
          value={type}
          options={['all', 'module', 'rule', 'contract', 'doc-sync', 'decision-ref', 'exception'].map((v) => ({ value: v, label: v }))}
          onChange={setType}
        />
        <Input className="w-44" placeholder={t('arch.composition.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
        <div className="ml-auto"><SemanticReviewTrigger projectId={projectId} /></div>
      </div>

      {actionError && <p className="break-all text-11 text-red-400">{actionError}</p>}

      <div className={mobile ? 'space-y-3' : 'grid grid-cols-[minmax(0,320px)_minmax(0,1fr)] gap-3'}>
        <Card className="min-w-0">
          <CardHeader><CardTitle>{t('arch.review.queue')}</CardTitle></CardHeader>
          <CardContent className="p-0">
            {review.isLoading && !review.data ? (
              <SkeletonRows rows={6} className="p-0" />
            ) : review.error && !review.data ? (
              <div className="space-y-2 p-3 text-xs">
                <p className="break-all text-red-400">{t('arch.loadFailed')}: {errorMessageOf(review.error)}</p>
                <Button size="sm" variant="outline" onClick={() => void review.refetch()}>{t('arch.retry')}</Button>
              </div>
            ) : items.length === 0 ? (
              <p className="p-3 text-xs text-neutral-500">{t('arch.review.empty')}</p>
            ) : (
              <>
                <ReviewList items={items} selectedId={selectedId} onSelect={selectProposal} />
                {review.hasNextPage && (
                  <div className="border-t border-edge/[0.08] p-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={review.isFetchingNextPage}
                      onClick={() => void review.fetchNextPage()}
                    >
                      {review.isFetchingNextPage ? t('arch.map.loading') : t('arch.map.loadMore')}
                    </Button>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>{t('arch.composition.inspector')}</CardTitle>
            {detail?.review.decision === 'pending' && (
              <div className="ml-auto flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" onClick={() => {
                  setEditing(true);
                  setEditId(detail.id);
                  setEditTitle(detail.title);
                  setEditSummary(detail.summary);
                  setEditRationale(detail.rationale);
                }}>{t('arch.review.edit')}</Button>
                <Button size="sm" disabled={busy} onClick={() => setConfirm({ decision: 'accept', proposalId: detail.id, etag })}>
                  {t('arch.review.accept')}
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm({ decision: 'defer', proposalId: detail.id, etag })}>
                  {t('arch.review.defer')}
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm({ decision: 'reject', proposalId: detail.id, etag })}>
                  {t('arch.review.reject')}
                </Button>
              </div>
            )}
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {proposal.isLoading && selectedId && !detail ? (
              <SkeletonLines lines={8} className="p-0" />
            ) : proposal.error && selectedId ? (
              <div className="space-y-2">
                <p className="break-all text-red-400">{errorMessageOf(proposal.error)}</p>
                <Button size="sm" variant="outline" onClick={() => void proposal.refetch()}>{t('arch.retry')}</Button>
              </div>
            ) : !selectedId || !detail ? (
              <p className="text-neutral-500">{t('arch.review.select')}</p>
            ) : editing && editId === detail.id ? (
              <div className="space-y-2">
                <label className="block space-y-1">
                  <span className="text-11 text-neutral-500">{t('arch.review.title')}</span>
                  <Input className="w-full" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                </label>
                <label className="block space-y-1">
                  <span className="text-11 text-neutral-500">{t('arch.review.summary')}</span>
                  <textarea className="min-h-20 w-full rounded-md border border-edge/[0.08] bg-neutral-900 px-2 py-1 text-xs text-neutral-200" value={editSummary} onChange={(e) => setEditSummary(e.target.value)} />
                </label>
                <label className="block space-y-1">
                  <span className="text-11 text-neutral-500">{t('arch.review.rationale')}</span>
                  <textarea className="min-h-20 w-full rounded-md border border-edge/[0.08] bg-neutral-900 px-2 py-1 text-xs text-neutral-200" value={editRationale} onChange={(e) => setEditRationale(e.target.value)} />
                </label>
                <div className="flex gap-2">
                  <Button size="sm" disabled={busy} onClick={() => void saveEdit()}>{t('arch.review.save')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setEditId(null); }}>{t('arch.review.cancel')}</Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="skill">{detail.kind}</Badge>
                  <Badge variant={detail.status === 'approved' ? 'skill' : 'warning'}>{detail.status}</Badge>
                  <Badge variant="other">{detail.source}</Badge>
                  <span className="text-11 text-neutral-500">rev {detail.revision}</span>
                </div>
                {detail.review.decision === 'pending' && <p className="text-amber-400">{t('arch.review.pendingNote')}</p>}
                <h4 className="break-all text-sm font-semibold text-neutral-100">{detail.title}</h4>
                <p className="break-words text-neutral-300">{detail.summary}</p>
                {detail.rationale && <p className="break-words text-neutral-400">{detail.rationale}</p>}
                {(detail.model || detail.promptVersion || detail.snapshotId) && (
                  <div className="space-y-1 rounded-lg border border-edge/[0.06] p-2 text-11 text-neutral-400">
                    <div className="font-medium text-neutral-300">{t('arch.review.audit')}</div>
                    {detail.model && <div>{t('arch.review.model')}: {detail.model}</div>}
                    {detail.promptVersion && <div>{t('arch.review.promptVersion')}: {detail.promptVersion}</div>}
                    {detail.snapshotId && <div className="break-all">{t('arch.review.snapshotId')}: {detail.snapshotId}</div>}
                  </div>
                )}
                <div>
                  <div className="mb-1 font-medium text-neutral-300">
                    {currentValue ? t('arch.review.compareTitle') : t('arch.review.proposedValue')}
                  </div>
                  {currentValue && (
                    <div className="mb-2 break-all text-11 text-amber-300">
                      {t('arch.review.changedKeys')}: {changedKeys.length > 0 ? changedKeys.join(', ') : '—'}
                    </div>
                  )}
                  <div className={currentValue ? 'grid grid-cols-1 gap-2 xl:grid-cols-2' : ''}>
                    {currentValue && (
                      <div>
                        <div className="mb-1 text-11 text-neutral-500">{t('arch.review.currentValue')}</div>
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-neutral-900/70 p-2 text-10 text-neutral-400">
                          {JSON.stringify(currentValue, null, 2)}
                        </pre>
                      </div>
                    )}
                    <div>
                      {currentValue && <div className="mb-1 text-11 text-neutral-500">{t('arch.review.proposedValue')}</div>}
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-neutral-900/70 p-2 text-10 text-neutral-400">
                        {JSON.stringify(detail.proposedValue, null, 2)}
                      </pre>
                    </div>
                  </div>
                </div>
                <div>
                  <div className="mb-1 font-medium text-neutral-300">{t('arch.review.docRefs')}</div>
                  {detail.docRefs.length === 0 ? <span className="text-neutral-500">—</span> : detail.docRefs.map((d, i) => (
                    <button
                      key={i}
                      type="button"
                      disabled={!onOpenFile}
                      onClick={() => onOpenFile?.(d.file)}
                      className="block w-full break-all text-left text-11 text-neutral-400 enabled:hover:text-blue-300"
                    >
                      {d.file} {d.section ?? ''} {d.quote ? `“${d.quote}”` : ''}
                    </button>
                  ))}
                </div>
                <div>
                  <div className="mb-1 font-medium text-neutral-300">{t('arch.review.evidence')}</div>
                  {detail.evidenceRefs.length === 0 ? <span className="text-neutral-500">—</span> : detail.evidenceRefs.map((ev) => (
                    <div key={ev.key} className="break-all text-11 text-neutral-400">
                      {ev.source} {ev.key} {ev.location ? `${ev.location.file}:${ev.location.line ?? ''}` : ''}
                    </div>
                  ))}
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>{t('arch.section.rules')}</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            {rules.isLoading && !rules.data ? (
              <SkeletonRows rows={4} className="p-0" />
            ) : (rules.data?.rules ?? []).length === 0 ? (
              <p className="text-xs text-neutral-500">{t('arch.section.rulesEmpty')}</p>
            ) : (
              (rules.data?.rules ?? []).map((r) => (
                <div key={r.id} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="break-all font-medium text-neutral-200">{r.id}</span>
                  <Badge variant={r.status === 'approved' ? 'skill' : 'warning'}>{r.status}</Badge>
                  <Badge variant="other">{r.severity}</Badge>
                  <Badge variant="other">{r.enforcement}</Badge>
                  <span className="text-11 text-neutral-500">{r.name}</span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>{t('arch.exceptions')}</CardTitle></CardHeader>
          <CardContent className="space-y-2">
            {exceptions.isLoading && !exceptions.data ? (
              <SkeletonRows rows={4} className="p-0" />
            ) : (exceptions.data?.exceptions ?? []).length === 0 ? (
              <p className="text-xs text-neutral-500">{t('arch.exceptions.empty')}</p>
            ) : (
              (exceptions.data?.exceptions ?? []).map((ex) => (
                <div key={ex.id} className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge variant={ex.active ? 'skill' : 'other'}>{ex.active ? t('arch.exceptions.active') : t('arch.exceptions.inactive')}</Badge>
                  <span className="font-medium text-neutral-200">{ex.ruleId}</span>
                  <span className="break-all text-11 text-neutral-400">{ex.reason}</span>
                  <span className="text-10 text-neutral-500">{ex.expiresAt ? formatStamp(ex.expiresAt) : t('arch.exceptions.permanent')}</span>
                  {!ex.revokedAt && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void revokeException(ex.id)}>
                      {t('arch.exceptions.revoke')}
                    </Button>
                  )}
                </div>
              ))
            )}
            <div className="space-y-2 border-t border-edge/[0.06] pt-2">
              <div className="text-11 font-medium text-neutral-300">{t('arch.exceptions.grant')}</div>
              <label className="flex flex-col gap-1 text-11 text-neutral-500">
                <span>{t('arch.exceptions.ruleId')}</span>
                <Input className="w-full" value={excRuleId} onChange={(e) => setExcRuleId(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-11 text-neutral-500">
                <span>{t('arch.exceptions.files')}</span>
                <Input className="w-full" value={excFiles} onChange={(e) => setExcFiles(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-11 text-neutral-500">
                <span>{t('arch.exceptions.reason')}</span>
                <Input className="w-full" value={excReason} onChange={(e) => setExcReason(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-11 text-neutral-500">
                <span className="flex items-center">{t('arch.exceptions.expiresAt')}<FieldHint>{t('arch.exceptions.expiresHint')}</FieldHint></span>
                <Input className="w-full" placeholder="2026-12-31T00:00:00Z" value={excExpires} onChange={(e) => setExcExpires(e.target.value)} />
              </label>
              <Button size="sm" variant="outline" disabled={busy || !excRuleId.trim() || !excReason.trim() || !excFiles.trim()} onClick={() => void grantException()}>
                {t('arch.exceptions.grant')}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm ? t(`arch.review.confirm${confirm.decision === 'accept' ? 'Accept' : confirm.decision === 'reject' ? 'Reject' : 'Defer'}` as never) : ''}
        message={confirm ? t(`arch.review.confirm${confirm.decision === 'accept' ? 'Accept' : confirm.decision === 'reject' ? 'Reject' : 'Defer'}` as never) : ''}
        confirmLabel={t('arch.review.confirm')}
        onConfirm={() => void runDecision()}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}
