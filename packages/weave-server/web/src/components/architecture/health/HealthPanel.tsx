import { Fragment, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SkeletonRows } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useArchitectureHealth } from '../use-architecture-queries';

const EVIDENCE_ID_RE = /^[a-f0-9]{64}$/i;

function EvidenceIdRow({ projectId, evidenceId }: { projectId: number; evidenceId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const detail = useQuery({
    queryKey: ['architecture', 'evidence-id', projectId, evidenceId],
    queryFn: ({ signal }) => api.getArchitectureEvidenceById(projectId, evidenceId, signal),
    enabled: open,
    staleTime: 60_000,
    retry: false,
  });
  const evidence = detail.data?.evidence;
  return (
    <div className="space-y-1 rounded border border-edge/[0.06] p-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <code className="break-all rounded bg-muted px-1 py-0.5 font-mono text-10 text-neutral-300">{evidenceId}</code>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-6 px-1.5 text-10"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {t('arch.health.evidenceDetail')}
        </Button>
      </div>
      {open && (
        <div className="text-10 text-neutral-400">
          {detail.isLoading ? (
            <p>{t('arch.health.evidenceLoading')}</p>
          ) : detail.error ? (
            <p className="text-red-400">{t('arch.health.evidenceLoadFailed')}</p>
          ) : evidence ? (
            <dl className="grid grid-cols-1 gap-x-3 gap-y-0.5 sm:grid-cols-2">
              <div className="break-all"><dt className="inline text-neutral-500">subjectRef: </dt><dd className="inline">{evidence.subjectRef}</dd></div>
              <div className="break-all"><dt className="inline text-neutral-500">predicate: </dt><dd className="inline">{evidence.predicate}</dd></div>
              <div className="break-all"><dt className="inline text-neutral-500">objectRef: </dt><dd className="inline">{evidence.objectRef ?? '-'}</dd></div>
              <div><dt className="inline text-neutral-500">resolution: </dt><dd className="inline">{evidence.resolutionStatus}</dd></div>
              <div><dt className="inline text-neutral-500">confidence: </dt><dd className="inline">{evidence.confidence}</dd></div>
              <div><dt className="inline text-neutral-500">source: </dt><dd className="inline">{evidence.source}</dd></div>
              <div><dt className="inline text-neutral-500">level: </dt><dd className="inline">{evidence.analysisLevel ?? '-'}</dd></div>
              <div className="break-all"><dt className="inline text-neutral-500">location: </dt><dd className="inline">{evidence.evidenceLocation ?? '-'}</dd></div>
            </dl>
          ) : null}
        </div>
      )}
    </div>
  );
}

function EvidenceRefList({ projectId, refs }: { projectId: number; refs: string[] }) {
  const t = useT();
  if (refs.length === 0) {
    return <p className="text-11 text-neutral-500">{t('arch.health.evidenceEmpty')}</p>;
  }
  return (
    <div className="max-h-64 space-y-1 overflow-y-auto">
      <div className="text-10 font-medium text-neutral-400">
        {t('arch.health.evidenceDetails')} ({refs.length})
      </div>
      {refs.map((ref, index) =>
        EVIDENCE_ID_RE.test(ref) ? (
          <EvidenceIdRow key={`${ref}-${index}`} projectId={projectId} evidenceId={ref} />
        ) : (
          <code
            key={`${ref}-${index}`}
            className="block break-all rounded bg-muted px-1 py-0.5 font-mono text-10 text-neutral-300"
          >
            {ref}
          </code>
        ),
      )}
    </div>
  );
}

export function HealthPanel({ projectId }: { projectId: number }) {
  const t = useT();
  const health = useArchitectureHealth(projectId);
  const metrics = health.data?.metrics ?? [];
  const [expanded, setExpanded] = useState<string | null>(null);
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
                {metrics.map((m) => {
                  const open = expanded === m.id;
                  return (
                    <Fragment key={m.id}>
                      <TableRow>
                        <TableCell className="break-all text-11">{m.id}</TableCell>
                        <TableCell className="text-11">{m.value === null ? 'N/A' : `${m.value}${m.unit ? ` ${m.unit}` : ''}`}</TableCell>
                        <TableCell>
                          <Badge variant={m.status === 'ok' ? 'skill' : m.status === 'error' ? 'warning' : m.status === 'warning' ? 'warning' : 'other'}>
                            {m.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-10 text-neutral-500">{m.formulaVersion}</TableCell>
                        <TableCell className="break-all text-11 text-neutral-400">{m.reason ?? '-'}</TableCell>
                        <TableCell className="text-11">
                          {m.evidenceRefs.length > 0 ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 px-1.5 text-11"
                              aria-expanded={open}
                              onClick={() => setExpanded(open ? null : m.id)}
                            >
                              {m.evidenceRefs.length}
                            </Button>
                          ) : (
                            '-'
                          )}
                        </TableCell>
                      </TableRow>
                      {open && (
                        <TableRow>
                          <TableCell colSpan={6} className="bg-neutral-900/50">
                            <EvidenceRefList projectId={projectId} refs={m.evidenceRefs} />
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
