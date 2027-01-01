import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FolderOpen, History, Info, Maximize2, Minimize2 } from 'lucide-react';
import { API_BASE, api, type SessionArtifact, type SessionArtifactEvent } from '@/lib/api';
import { resolveDocRelative } from '@/lib/markdown-path';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { useToast } from '@/components/Toast';
import { OfficePreviewUrl } from '@/components/file-browser/OfficePreview';
import { DownloadButton } from '@/components/ui/download-button';
import { documentKindOf } from '@/components/file-browser/preview-kind';
import { isMarkdown, sizeText } from './outputs-tree';

function sourceLabel(t: ReturnType<typeof useT>, kind: string): string {
  if (kind === 'write' || kind === 'command' || kind === 'mention') {
    return t(`tasks.outputsSourceKind.${kind}` as Parameters<typeof t>[0]);
  }
  return kind;
}

function actionLabel(t: ReturnType<typeof useT>, action: SessionArtifactEvent['action']): string {
  return t(`tasks.outputsAction.${action}` as Parameters<typeof t>[0]);
}

function ArtifactPreview({
  sessionId,
  artifact,
  onMdContextMenu,
}: {
  sessionId: string;
  artifact: SessionArtifact;
  onMdContextMenu?: (e: React.MouseEvent) => void;
}) {
  const t = useT();
  const url = api.sessionArtifactFileUrl(sessionId, artifact.artifactId, artifact.mtime);
  const downloadUrl = api.sessionArtifactFileUrl(sessionId, artifact.artifactId, artifact.mtime, true);
  const isMd = isMarkdown(artifact.ext);
  const docKind = documentKindOf(artifact.name);
  const isPdf = docKind === 'pdf';
  const isOffice = docKind === 'docx' || docKind === 'xlsx' || docKind === 'pptx';
  const textQuery = useQuery({
    queryKey: ['session-artifact-text', sessionId, artifact.artifactId, artifact.mtime],
    queryFn: async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${res.status}`);
      return res.text();
    },
    enabled: isMd,
    staleTime: 30_000,
    retry: false,
  });
  const mdResolve = useMemo(() => {
    const fileUrl = (path: string): string => {
      const params = new URLSearchParams({ path, artifact: artifact.artifactId });
      return `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`;
    };
    return {
      image: (src: string): string => {
        const resolved = resolveDocRelative(artifact.path, src, { root: 'absolute' });
        return resolved ? fileUrl(resolved.path) : src;
      },
      link: (href: string): { href: string } | null => {
        const resolved = resolveDocRelative(artifact.path, href, { root: 'absolute' });
        if (!resolved) return null;
        return { href: `${fileUrl(resolved.path)}${resolved.hash}` };
      },
    };
  }, [artifact.artifactId, artifact.path, sessionId]);
  if (artifact.status === 'archived') {
    return <p className="p-4 text-11 text-neutral-500">{t('tasks.outputsArchivedHint')}</p>;
  }
  if (isPdf) {
    return <iframe key={url} src={url} title={artifact.name} className="min-h-0 flex-1 border-0 bg-white" />;
  }
  if (isOffice) {
    return <OfficePreviewUrl key={url} name={artifact.name} url={url} />;
  }
  if (isMd) {
    if (textQuery.isPending) return <p className="p-4 text-11 text-neutral-500">{t('tasks.outputsLoading')}</p>;
    if (textQuery.error) return <p className="p-4 text-11 text-rose-300">{t('tasks.outputsPreviewFailed')}</p>;
    return (
      <div
        className="min-h-0 flex-1 overflow-y-auto p-3"
        onContextMenu={(e) => {
          if (!onMdContextMenu) return;
          e.preventDefault();
          onMdContextMenu(e);
        }}
      >
        <AssistantMarkdown text={textQuery.data ?? ''} resolve={mdResolve} />
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
      <p className="text-11 text-neutral-500">{t('tasks.outputsNoPreview')}</p>
      <DownloadButton url={downloadUrl} name={artifact.name} variant="label" />
    </div>
  );
}

export function ArtifactDetail({
  sessionId,
  artifact,
  onMdContextMenu,
}: {
  sessionId: string;
  artifact: SessionArtifact;
  onMdContextMenu?: (e: React.MouseEvent) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [mode, setMode] = useState<'preview' | 'detail'>('preview');
  const [fullscreen, setFullscreen] = useState(false);
  const detail = useQuery({
    queryKey: ['session-artifact-detail', sessionId, artifact.artifactId],
    queryFn: () => api.sessionArtifactDetail(sessionId, artifact.artifactId),
    enabled: mode === 'detail',
    staleTime: 0,
    retry: false,
  });
  const openFolder = (): void => {
    void api.openSessionArtifactFolder(sessionId, artifact.artifactId).catch(() => {
      toast.show('error', t('tasks.outputsOpenFolderFailed'));
    });
  };
  const downloadUrl = api.sessionArtifactFileUrl(sessionId, artifact.artifactId, artifact.mtime, true);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.06] px-2 py-1.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-11 font-medium text-neutral-200">{artifact.name}</p>
          <p className="truncate text-10 text-neutral-500">{artifact.path}</p>
        </div>
        <DownloadButton url={downloadUrl} name={artifact.name} />
        <Tooltip label={t('tasks.outputsOpenFolder')}>
          <button
            type="button"
            aria-label={t('tasks.outputsOpenFolder')}
            disabled={artifact.status === 'archived'}
            onClick={openFolder}
            className="rounded p-1 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-200 disabled:opacity-40"
          >
            <FolderOpen className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.06] px-2 py-1">
        {(['preview', 'detail'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={cn(
              'rounded px-2 py-0.5 text-10',
              mode === m ? 'bg-edge/[0.1] text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
            )}
          >
            {m === 'preview' ? t('tasks.outputsPreview') : t('tasks.outputsDetails')}
          </button>
        ))}
        {mode === 'preview' && artifact.status === 'active' && (
          <Tooltip label={t('tasks.outputsFullscreen')} className="ml-auto">
            <button
              type="button"
              aria-label={t('tasks.outputsFullscreen')}
              onClick={() => setFullscreen(true)}
              className="rounded p-1 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
      </div>
      {mode === 'preview' ? (
        <ArtifactPreview sessionId={sessionId} artifact={artifact} onMdContextMenu={onMdContextMenu} />
      ) : (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3 text-11">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-neutral-400">
            <dt>{t('tasks.outputsDetailsSize')}</dt>
            <dd className="text-neutral-300">{sizeText(artifact.size) || '—'}</dd>
            <dt>{t('tasks.outputsDetailsExt')}</dt>
            <dd className="text-neutral-300">.{artifact.ext}</dd>
            <dt>{t('tasks.outputsDetailsFirstSeen')}</dt>
            <dd className="text-neutral-300">{formatStamp(artifact.firstSeenAt)}</dd>
            <dt>{t('tasks.outputsDetailsLastSeen')}</dt>
            <dd className="text-neutral-300">{formatStamp(artifact.lastSeenAt)}</dd>
            <dt>{t('tasks.outputsDetailsStatus')}</dt>
            <dd className="text-neutral-300">
              {artifact.status === 'active' ? t('tasks.outputsStatusActive') : t('tasks.outputsStatusArchived')}
            </dd>
          </dl>
          <div>
            <p className="mb-1 flex items-center gap-1 font-medium text-neutral-300">
              <Info className="h-3 w-3" />
              {t('tasks.outputsSource')}
            </p>
            <p className="rounded border border-edge/[0.08] bg-neutral-950/40 p-2 text-10 text-neutral-400">
              {sourceLabel(t, artifact.lastSourceKind)}
              {artifact.lastSourceSummary ? ` · ${artifact.lastSourceSummary}` : ''}
            </p>
          </div>
          <div>
            <p className="mb-1 flex items-center gap-1 font-medium text-neutral-300">
              <History className="h-3 w-3" />
              {t('tasks.outputsHistoryTimeline')}
            </p>
            {detail.isPending ? (
              <p className="text-10 text-neutral-500">{t('tasks.outputsLoading')}</p>
            ) : detail.error ? (
              <p className="text-10 text-rose-300">{t('tasks.outputsDetailFailed')}</p>
            ) : (
              <ul className="space-y-1.5">
                {(detail.data?.events ?? []).map((event, i) => (
                  <li key={`${event.at}:${event.action}:${i}`} className="rounded border border-edge/[0.06] p-1.5 text-10">
                    <div className="flex items-center gap-1 text-neutral-300">
                      <span>{actionLabel(t, event.action)}</span>
                      <span className="text-neutral-500">{formatStamp(event.at)}</span>
                      {event.toolName && <span className="text-neutral-500">· {event.toolName}</span>}
                    </div>
                    {event.snippet && <p className="mt-0.5 break-all text-neutral-500">{event.snippet}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      <Overlay
        open={fullscreen}
        onClose={() => setFullscreen(false)}
        zIndex={60}
        backdrop={false}
        containerClassName="inset-0"
      >
        <div className="flex h-full w-full flex-col bg-neutral-950">
          <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.08] px-3 py-2">
            <p className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-200">{artifact.name}</p>
            <DownloadButton url={downloadUrl} name={artifact.name} />
            <Tooltip label={t('tasks.outputsExitFullscreen')}>
              <button
                type="button"
                aria-label={t('tasks.outputsExitFullscreen')}
                onClick={() => setFullscreen(false)}
                className="rounded p-1 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-200"
              >
                <Minimize2 className="h-4 w-4" />
              </button>
            </Tooltip>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <ArtifactPreview sessionId={sessionId} artifact={artifact} onMdContextMenu={onMdContextMenu} />
          </div>
        </div>
      </Overlay>
    </div>
  );
}

