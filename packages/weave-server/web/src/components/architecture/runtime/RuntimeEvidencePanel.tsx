import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type ArchitectureRuntimeEvidenceProposal } from '@/lib/api';
import { copyText } from '@/lib/clipboard';
import { formatStamp } from '@/lib/hook-payload';
import { buildRuntimeEvidencePrompt } from '../architecture-model';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { FieldHint } from '@/components/ui/field-hint';
import { Input } from '@/components/ui/input';
import { SkeletonRows } from '@/components/ui/skeleton';
import {
  useArchitectureModules,
  useArchitectureRuntimeEvidence,
  useArchitectureRuntimeProposals,
} from '../use-architecture-queries';

const PREDICATE_PRESETS = [
  'runtime-observed',
  'runtime-entrypoint',
  'runtime-calls',
  'runtime-config',
  'runtime-boundary',
];

export function RuntimeEvidencePanel({ projectId }: { projectId: number }) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const evidence = useArchitectureRuntimeEvidence(projectId);
  const proposals = useArchitectureRuntimeProposals(projectId, 'pending');
  const modules = useArchitectureModules(projectId, 'approved');
  const [subjectRef, setSubjectRef] = useState('');
  const [predicate, setPredicate] = useState('runtime-observed');
  const [objectRef, setObjectRef] = useState('');
  const [location, setLocation] = useState('');
  const [confidence, setConfidence] = useState('0.8');
  const [rationale, setRationale] = useState('');
  const [busy, setBusy] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState('');
  const items = evidence.data?.items ?? [];
  const pending = proposals.data?.items ?? [];
  const normalizedFilter = filter.trim().toLowerCase();
  const matchesFilter = (parts: Array<string | number | null | undefined>): boolean =>
    !normalizedFilter || parts.some((part) => String(part ?? '').toLowerCase().includes(normalizedFilter));
  const visiblePending = useMemo(
    () => pending.filter((item) => matchesFilter([
      item.proposalId, item.subjectRef, item.predicate, item.objectRef, item.location, item.rationale, item.createdBy,
    ])),
    [pending, normalizedFilter],
  );
  const visibleItems = useMemo(
    () => items.filter((item) => matchesFilter([
      item.evidenceId, item.subjectRef, item.predicate, item.objectRef, item.evidenceLocation, item.source,
    ])),
    [items, normalizedFilter],
  );
  const copyPrompt = async () => {
    const prompt = buildRuntimeEvidencePrompt({
      projectId,
      filter,
      pending: visiblePending.map((item) => ({
        id: item.proposalId,
        subjectRef: item.subjectRef,
        predicate: item.predicate,
        objectRef: item.objectRef,
        location: item.location,
        confidence: item.confidence,
        rationale: item.rationale,
        createdBy: item.createdBy,
        createdAt: item.createdAt,
      })),
      active: visibleItems.map((item) => ({
        id: item.evidenceId,
        subjectRef: item.subjectRef,
        predicate: item.predicate,
        objectRef: item.objectRef,
        location: item.evidenceLocation,
        confidence: item.confidence,
        createdAt: item.createdAt,
      })),
    });
    const ok = await copyText(prompt);
    show(ok ? 'success' : 'error', ok ? t('arch.runtime.promptCopied') : t('common.copyFailed'));
  };
  const subjectOptions = useMemo(() => {
    const options = (modules.data?.modules ?? []).slice(0, 200).map((m) => ({
      value: `module:${m.id}`,
      label: `module:${m.id}`,
      hint: m.name,
    }));
    if (subjectRef && !options.some((o) => o.value === subjectRef)) {
      options.unshift({ value: subjectRef, label: subjectRef, hint: '' });
    }
    return options;
  }, [modules.data, subjectRef]);
  const predicateOptions = useMemo(() => {
    const options = PREDICATE_PRESETS.map((p) => ({ value: p, label: p }));
    if (predicate && !options.some((o) => o.value === predicate)) {
      options.unshift({ value: predicate, label: predicate });
    }
    return options;
  }, [predicate]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['architecture'] });

  const submit = async () => {
    if (!subjectRef.trim()) return;
    setBusy(true);
    try {
      const parsedConfidence = Number(confidence);
      await api.proposeArchitectureRuntimeEvidence(projectId, {
        subjectRef: subjectRef.trim(),
        predicate: predicate.trim() || 'runtime-observed',
        ...(objectRef.trim() ? { objectRef: objectRef.trim() } : {}),
        ...(location.trim() ? { location: location.trim() } : {}),
        ...(Number.isFinite(parsedConfidence) ? { confidence: parsedConfidence } : {}),
        ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
      });
      show('success', t('arch.runtime.submitted'));
      setSubjectRef('');
      setObjectRef('');
      setLocation('');
      setRationale('');
      refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      show('error', err instanceof ApiError && err.code === 'runtime-evidence-disabled' ? t('arch.runtime.disabled') : msg);
    } finally {
      setBusy(false);
    }
  };

  const decide = async (proposal: ArchitectureRuntimeEvidenceProposal, decision: 'approve' | 'reject') => {
    setDecidingId(proposal.proposalId);
    try {
      const reason = reasons[proposal.proposalId]?.trim();
      await api.decideArchitectureRuntimeEvidenceProposal(projectId, proposal.proposalId, {
        decision,
        ...(reason ? { reason } : {}),
      });
      show('success', decision === 'approve' ? t('arch.runtime.approved') : t('arch.runtime.rejected'));
      setReasons((prev) => {
        const next = { ...prev };
        delete next[proposal.proposalId];
        return next;
      });
      refresh();
    } catch (err) {
      show('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingId(null);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('arch.runtime.title')}</CardTitle>
        <FieldHint>{t('arch.runtime.hint')}</FieldHint>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 border-t border-edge/[0.08] pt-2">
          <Input
            className="min-w-[160px] flex-1"
            placeholder={t('arch.runtime.filter')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <Button size="sm" variant="outline" onClick={() => void copyPrompt()}>
            {t('arch.runtime.copyPrompt')}
          </Button>
        </div>
        <div className="space-y-1.5 border-t border-edge/[0.08] pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-11 font-medium text-neutral-300">{t('arch.runtime.pending')}</span>
            <Badge variant="warning">{proposals.data?.counts.pending ?? pending.length}</Badge>
          </div>
          {proposals.isLoading && !proposals.data ? (
            <SkeletonRows rows={2} className="p-0" />
          ) : proposals.error && !proposals.data ? (
            <p className="break-all text-xs text-red-400">{String(proposals.error)}</p>
          ) : visiblePending.length === 0 ? (
            <p className="text-xs text-neutral-500">{t('arch.runtime.pendingEmpty')}</p>
          ) : (
            <div className="max-h-72 space-y-1.5 overflow-y-auto">
              {visiblePending.map((item) => (
                <div key={item.proposalId} className="rounded-lg border border-amber-500/20 bg-amber-500/[0.04] p-2 text-11">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all font-medium text-neutral-200">{item.subjectRef}</span>
                    <span className="text-neutral-400">{item.predicate}</span>
                    {item.objectRef && <span className="break-all text-neutral-400">→ {item.objectRef}</span>}
                    <span className="ml-auto text-10 text-neutral-500">{formatStamp(item.createdAt)}</span>
                  </div>
                  {item.rationale && <p className="mt-1 break-all text-10 text-neutral-400">{item.rationale}</p>}
                  <div className="mt-1 flex flex-wrap gap-2 text-10 text-neutral-500">
                    <span>confidence {item.confidence}</span>
                    {item.location && <span className="break-all">{item.location}</span>}
                    <span>{item.createdBy}</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <Input
                      className="min-w-[140px] flex-1"
                      placeholder={t('arch.runtime.reason')}
                      value={reasons[item.proposalId] ?? ''}
                      onChange={(e) => setReasons((prev) => ({ ...prev, [item.proposalId]: e.target.value }))}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={decidingId === item.proposalId}
                      onClick={() => void decide(item, 'approve')}
                    >
                      {t('arch.runtime.approve')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={decidingId === item.proposalId}
                      onClick={() => void decide(item, 'reject')}
                    >
                      {t('arch.runtime.reject')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-1.5 border-t border-edge/[0.08] pt-2">
          <div className="text-11 font-medium text-neutral-300">{t('arch.runtime.active')}</div>
          {evidence.isLoading && !evidence.data ? (
            <SkeletonRows rows={2} className="p-0" />
          ) : evidence.error && !evidence.data ? (
            <p className="break-all text-xs text-red-400">{String(evidence.error)}</p>
          ) : visibleItems.length === 0 ? (
            <p className="text-xs text-neutral-500">{t('arch.runtime.empty')}</p>
          ) : (
            <div className="max-h-56 space-y-1 overflow-y-auto">
              {visibleItems.map((item) => (
                <div key={item.evidenceId} className="rounded-lg border border-edge/[0.08] p-2 text-11">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="skill">{item.source}</Badge>
                    <Badge variant="other">{item.analysisLevel ?? '-'}</Badge>
                    <span className="break-all font-medium text-neutral-200">{item.subjectRef}</span>
                    <span className="text-neutral-400">{item.predicate}</span>
                    {item.objectRef && <span className="break-all text-neutral-400">→ {item.objectRef}</span>}
                    <span className="ml-auto text-10 text-neutral-500">{formatStamp(item.createdAt)}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2 text-10 text-neutral-500">
                    <span>confidence {item.confidence}</span>
                    {item.evidenceLocation && <span className="break-all">{item.evidenceLocation}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 border-t border-edge/[0.08] pt-2">
          <div className="text-11 font-medium text-neutral-300">{t('arch.runtime.add')}</div>
          <FieldHint>{t('arch.runtime.fieldsHint')}</FieldHint>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Combobox
              className="w-full"
              value={subjectRef}
              options={subjectOptions}
              onChange={setSubjectRef}
              placeholder={t('arch.runtime.subjectRef')}
              searchPlaceholder={t('arch.runtime.searchSubject')}
              creatable
            />
            <Combobox
              className="w-full"
              value={predicate}
              options={predicateOptions}
              onChange={setPredicate}
              placeholder={t('arch.runtime.predicate')}
              searchPlaceholder={t('arch.runtime.searchPredicate')}
              creatable
              clearable={false}
            />
            <Input placeholder={t('arch.runtime.objectRef')} value={objectRef} onChange={(e) => setObjectRef(e.target.value)} />
            <Input placeholder={t('arch.runtime.location')} value={location} onChange={(e) => setLocation(e.target.value)} />
            <Input placeholder={t('arch.runtime.confidence')} value={confidence} onChange={(e) => setConfidence(e.target.value)} />
            <Input placeholder={t('arch.runtime.rationale')} value={rationale} onChange={(e) => setRationale(e.target.value)} />
          </div>
          <Button size="sm" variant="outline" disabled={busy || !subjectRef.trim()} onClick={() => void submit()}>
            {t('arch.runtime.submit')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
