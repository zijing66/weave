import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FieldHint } from '@/components/ui/field-hint';
import { Input } from '@/components/ui/input';
import { SkeletonRows } from '@/components/ui/skeleton';
import { useArchitectureRuntimeEvidence } from '../use-architecture-queries';

export function RuntimeEvidencePanel({ projectId }: { projectId: number }) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  const evidence = useArchitectureRuntimeEvidence(projectId);
  const [subjectRef, setSubjectRef] = useState('');
  const [predicate, setPredicate] = useState('runtime-observed');
  const [objectRef, setObjectRef] = useState('');
  const [location, setLocation] = useState('');
  const [confidence, setConfidence] = useState('0.8');
  const [busy, setBusy] = useState(false);
  const items = evidence.data?.items ?? [];

  const submit = async () => {
    if (!subjectRef.trim()) return;
    setBusy(true);
    try {
      const parsedConfidence = Number(confidence);
      await api.ingestArchitectureRuntimeEvidence(projectId, [
        {
          subjectRef: subjectRef.trim(),
          predicate: predicate.trim() || 'runtime-observed',
          ...(objectRef.trim() ? { objectRef: objectRef.trim() } : {}),
          ...(location.trim() ? { location: location.trim() } : {}),
          ...(Number.isFinite(parsedConfidence) ? { confidence: parsedConfidence } : {}),
        },
      ]);
      show('success', t('arch.runtime.submitted'));
      setSubjectRef('');
      setObjectRef('');
      setLocation('');
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      show('error', /runtime-evidence-disabled/i.test(msg) ? t('arch.runtime.disabled') : msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('arch.runtime.title')}</CardTitle>
        <FieldHint>{t('arch.runtime.hint')}</FieldHint>
      </CardHeader>
      <CardContent className="space-y-3">
        {evidence.isLoading && !evidence.data ? (
          <SkeletonRows rows={3} className="p-0" />
        ) : evidence.error && !evidence.data ? (
          <p className="break-all text-xs text-red-400">{String(evidence.error)}</p>
        ) : items.length === 0 ? (
          <p className="text-xs text-neutral-500">{t('arch.runtime.empty')}</p>
        ) : (
          <div className="space-y-1">
            {items.map((item) => (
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
        <div className="space-y-2 border-t border-edge/[0.08] pt-2">
          <div className="text-11 font-medium text-neutral-300">{t('arch.runtime.add')}</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input placeholder={t('arch.runtime.subjectRef')} value={subjectRef} onChange={(e) => setSubjectRef(e.target.value)} />
            <Input placeholder={t('arch.runtime.predicate')} value={predicate} onChange={(e) => setPredicate(e.target.value)} />
            <Input placeholder={t('arch.runtime.objectRef')} value={objectRef} onChange={(e) => setObjectRef(e.target.value)} />
            <Input placeholder={t('arch.runtime.location')} value={location} onChange={(e) => setLocation(e.target.value)} />
            <Input placeholder={t('arch.runtime.confidence')} value={confidence} onChange={(e) => setConfidence(e.target.value)} />
          </div>
          <Button size="sm" variant="outline" disabled={busy || !subjectRef.trim()} onClick={() => void submit()}>
            {t('arch.runtime.submit')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
