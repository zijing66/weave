import { useEffect, useMemo, useState, type MutableRefObject, type ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronDown, ChevronRight, Eye, File, FileSpreadsheet, FileText, FileType, Folder, FolderOpen, History, Info, Maximize2, Minimize2, Presentation, Search } from 'lucide-react';
import { API_BASE, api, type SessionArtifact, type SessionArtifactEvent } from '@/lib/api';
import { resolveDocRelative } from '@/lib/markdown-path';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { useToast } from '@/components/Toast';
import { OfficePreviewUrl } from '@/components/file-browser/OfficePreview';
import { DownloadButton } from '@/components/ui/download-button';
import { documentKindOf } from '@/components/file-browser/preview-kind';
import { useSessionArtifacts } from './use-session-artifacts';

function sizeText(bytes: number | null): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function isMarkdown(ext: string): boolean {
  return ext === 'md' || ext === 'markdown';
}

function formatIconOf(ext: string): { Icon: typeof FileText; className: string } {
  const normalized = ext.toLowerCase();
  if (normalized === 'md' || normalized === 'markdown') return { Icon: FileText, className: 'text-sky-300' };
  if (normalized === 'pdf') return { Icon: FileType, className: 'text-rose-300' };
  if (normalized === 'docx' || normalized === 'doc') return { Icon: FileText, className: 'text-blue-300' };
  if (normalized === 'xlsx' || normalized === 'xls' || normalized === 'csv') return { Icon: FileSpreadsheet, className: 'text-emerald-300' };
  if (normalized === 'pptx' || normalized === 'ppt') return { Icon: Presentation, className: 'text-orange-300' };
  return { Icon: File, className: 'text-neutral-400' };
}

interface DirNode {
  name: string;
  key: string;
  dirs: Map<string, DirNode>;
  files: SessionArtifact[];
  count: number;
  latest: string;
}

function mtimeOf(artifact: SessionArtifact): string {
  return artifact.mtime ?? artifact.lastSeenAt;
}

function buildArtifactForest(items: SessionArtifact[]): DirNode[] {
  if (items.length === 0) return [];
  const roots = new Map<string, DirNode>();
  const make = (name: string, key: string): DirNode => ({
    name,
    key,
    dirs: new Map(),
    files: [],
    count: 0,
    latest: '',
  });
  const childOf = (map: Map<string, DirNode>, parentKey: string, seg: string): DirNode => {
    let child = map.get(seg);
    if (!child) {
      const key = !parentKey ? seg : parentKey === '/' ? `/${seg}` : `${parentKey}/${seg}`;
      child = make(seg, key);
      map.set(seg, child);
    }
    return child;
  };
  for (const item of items) {
    const raw = item.path.replace(/\\/g, '/');
    const segs = raw.split('/').filter(Boolean);
    const dirSegs = raw.startsWith('/') ? ['/', ...segs.slice(0, -1)] : segs.slice(0, -1);
    if (dirSegs.length === 0) dirSegs.push('.');
    let map = roots;
    let node: DirNode | null = null;
    for (const seg of dirSegs) {
      node = childOf(map, node?.key ?? '', seg);
      map = node.dirs;
    }
    node!.files.push(item);
  }
  const finalize = (node: DirNode): void => {
    let count = node.files.length;
    let latest = node.files.reduce((max, f) => (mtimeOf(f) > max ? mtimeOf(f) : max), '');
    for (const child of node.dirs.values()) {
      finalize(child);
      count += child.count;
      if (child.latest > latest) latest = child.latest;
    }
    node.count = count;
    node.latest = latest;
  };
  const list = [...roots.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const root of list) finalize(root);
  return list;
}

function collectDirKeys(nodes: readonly DirNode[], out: Set<string>): void {
  for (const node of nodes) {
    out.add(node.key);
    collectDirKeys([...node.dirs.values()], out);
  }
}

function sourceLabel(t: ReturnType<typeof useT>, kind: string): string {
  if (kind === 'write' || kind === 'command' || kind === 'mention') {
    return t(`tasks.outputsSourceKind.${kind}` as Parameters<typeof t>[0]);
  }
  return kind;
}

function actionLabel(t: ReturnType<typeof useT>, action: SessionArtifactEvent['action']): string {
  return t(`tasks.outputsAction.${action}` as Parameters<typeof t>[0]);
}

function ArtifactPreview({ sessionId, artifact }: { sessionId: string; artifact: SessionArtifact }) {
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
    const fileUrl = (path: string): string =>
      `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`;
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
  }, [artifact.path, sessionId]);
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
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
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

function ArtifactDetail({ sessionId, artifact }: { sessionId: string; artifact: SessionArtifact }) {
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
        <ArtifactPreview sessionId={sessionId} artifact={artifact} />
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
            <ArtifactPreview sessionId={sessionId} artifact={artifact} />
          </div>
        </div>
      </Overlay>
    </div>
  );
}

export function OutputsPanel({
  sessionId,
  mobileBackRef,
}: {
  sessionId: string;
  mobileBackRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const t = useT();
  const toast = useToast();
  const query = useSessionArtifacts(sessionId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [extFilter, setExtFilter] = useState<string | null>(null);
  const searching = search.trim().length > 0;
  const historyQuery = useSessionArtifacts(sessionId, { history: true, enabled: historyOpen || searching });
  const data = query.data;
  const selected =
    data?.items.find((a) => a.artifactId === selectedId) ??
    historyQuery.data?.history?.find((a) => a.artifactId === selectedId) ??
    data?.history?.find((a) => a.artifactId === selectedId) ??
    null;

  useEffect(() => {
    if (!mobileBackRef || !selectedId) return;
    const handler = (): boolean => {
      setSelectedId(null);
      return true;
    };
    mobileBackRef.current = handler;
    return () => {
      if (mobileBackRef.current === handler) mobileBackRef.current = null;
    };
  }, [mobileBackRef, selectedId]);

  if (selected) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.06] px-2 py-1.5">
          <button
            type="button"
            onClick={() => setSelectedId(null)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-11 text-neutral-300 hover:bg-edge/[0.08]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('tasks.outputsBack')}
          </button>
        </div>
        <ArtifactDetail sessionId={sessionId} artifact={selected} />
      </div>
    );
  }

  if (query.isPending) {
    return <p className="p-4 text-center text-11 text-neutral-500">{t('tasks.outputsLoading')}</p>;
  }
  if (data && !data.supported) {
    return <p className="p-4 text-center text-11 text-neutral-500">{t('tasks.outputsUnsupported')}</p>;
  }
  if (!data) {
    return <p className="p-4 text-center text-11 text-rose-300">{t('tasks.outputsPreviewFailed')}</p>;
  }
  const needle = search.trim().toLowerCase();
  const allArtifacts = [...data.items, ...(historyQuery.data?.history ?? data.history ?? [])];
  const formatCounts = new Map<string, number>();
  for (const artifact of allArtifacts) {
    const ext = artifact.ext.toLowerCase();
    if (!ext) continue;
    formatCounts.set(ext, (formatCounts.get(ext) ?? 0) + 1);
  }
  const formats = [...formatCounts.keys()].sort();
  const activeExt = extFilter && (formats.includes(extFilter) || data.items.some((a) => a.ext.toLowerCase() === extFilter)) ? extFilter : null;
  const matches = (a: SessionArtifact): boolean =>
    (!needle || a.name.toLowerCase().includes(needle)) &&
    (!activeExt || a.ext.toLowerCase() === activeExt);
  const filteredItems = data.items.filter(matches);
  const projectItems = filteredItems.filter((a) => a.scope === 'project');
  const externalItems = filteredItems.filter((a) => a.scope === 'external');
  const historyItems = (historyQuery.data?.history ?? data.history ?? []).filter(matches);
  const filtering = searching || activeExt !== null;
  const showHistory = historyOpen || filtering;
  const noMatches = filtering && !historyQuery.isPending && filteredItems.length === 0 && historyItems.length === 0;

  const renderRow = (artifact: SessionArtifact, depth: number): ReactElement => {
    const { Icon, className } = formatIconOf(artifact.ext);
    return (
    <li key={artifact.artifactId} className="group flex items-center gap-1.5 border-b border-edge/[0.04] py-1.5 pr-2 text-11" style={{ paddingLeft: 8 + depth * 12 }}>
      <Icon className={cn('h-3.5 w-3.5 shrink-0', className)} />
      <button
        type="button"
        onClick={() => setSelectedId(artifact.artifactId)}
        className="min-w-0 flex-1 text-left"
      >
        <span className="block truncate text-neutral-200">{artifact.name}</span>
      </button>
      {artifact.ext && (
        <span className="shrink-0 rounded bg-edge/[0.08] px-1 text-9 uppercase text-neutral-400">
          .{artifact.ext}
        </span>
      )}
      <span className="shrink-0 text-10 tabular-nums text-neutral-500">{sizeText(artifact.size)}</span>
      <span className="shrink-0 text-10 tabular-nums text-neutral-600">
        {formatStamp(mtimeOf(artifact))}
      </span>
      <Tooltip label={t('tasks.outputsPreview')}>
        <button
          type="button"
          aria-label={t('tasks.outputsPreview')}
          onClick={() => setSelectedId(artifact.artifactId)}
          className="shrink-0 rounded p-1 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
        >
          <Eye className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
      <Tooltip label={t('tasks.outputsOpenFolder')}>
        <button
          type="button"
          aria-label={t('tasks.outputsOpenFolder')}
          disabled={artifact.status === 'archived'}
          onClick={() => {
            void api.openSessionArtifactFolder(sessionId, artifact.artifactId).catch(() => {
              toast.show('error', t('tasks.outputsOpenFolderFailed'));
            });
          }}
          className="shrink-0 rounded p-1 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200 disabled:opacity-40"
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </button>
      </Tooltip>
    </li>
    );
  };

  const toggleDir = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderNode = (node: DirNode, depth: number): ReactElement => {
    const open = !collapsed.has(node.key);
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    const files = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    return (
      <div key={node.key}>
        <button
          type="button"
          onClick={() => toggleDir(node.key)}
          className="flex w-full items-center gap-1 py-1 pr-2 text-left text-10 text-neutral-400 hover:bg-edge/[0.04]"
          style={{ paddingLeft: 8 + depth * 12 }}
        >
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Folder className="h-3 w-3 shrink-0 text-amber-400/70" />
          <span className="min-w-0 truncate" title={node.key}>
            {node.name || '/'}
          </span>
          <span className="shrink-0 rounded bg-edge/[0.08] px-1 text-9 tabular-nums text-neutral-400">
            {node.count}
          </span>
          <span className="ml-auto shrink-0 tabular-nums text-neutral-600">{node.latest ? formatStamp(node.latest) : ''}</span>
        </button>
        {open && (
          <div>
            {dirs.map((child) => renderNode(child, depth + 1))}
            {files.length > 0 && <ul>{files.map((file) => renderRow(file, depth + 1))}</ul>}
          </div>
        )}
      </div>
    );
  };

  const renderTree = (items: SessionArtifact[]): ReactElement | null => {
    const roots = buildArtifactForest(items);
    return roots.length > 0 ? <>{roots.map((root) => renderNode(root, 0))}</> : null;
  };

  const renderGroup = (title: string, items: SessionArtifact[]): ReactElement | null => {
    if (items.length === 0) return null;
    return (
      <div>
        <div className="sticky top-0 z-10 flex items-center gap-1 bg-neutral-950/90 px-2 py-1 text-10 font-medium text-neutral-400 backdrop-blur">
          {title} ({items.length})
        </div>
        {renderTree(items)}
      </div>
    );
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {(data.items.length > 0 || data.historyCount > 0) && (
        <div className="border-b border-edge/[0.06] px-2 py-1">
          <div className="flex items-center gap-1">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-neutral-500" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('tasks.outputsSearch')}
                className="w-full py-0.5 pl-6 text-10"
              />
            </div>
            <button
              type="button"
              onClick={() => setCollapsed(new Set())}
              className="shrink-0 rounded px-1.5 py-0.5 text-10 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              {t('tasks.outputsExpandAll')}
            </button>
            <button
              type="button"
              onClick={() => {
                const keys = new Set<string>();
                collectDirKeys(buildArtifactForest(filteredItems), keys);
                collectDirKeys(buildArtifactForest(historyItems), keys);
                setCollapsed(keys);
              }}
              className="shrink-0 rounded px-1.5 py-0.5 text-10 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              {t('tasks.outputsCollapseAll')}
            </button>
          </div>
          {formats.length > 0 && (
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setExtFilter(null)}
                className={cn(
                  'rounded px-1.5 py-0.5 text-10',
                  activeExt === null
                    ? 'bg-edge/[0.12] text-neutral-100'
                    : 'text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-300',
                )}
              >
                {t('tasks.outputsAllFormats')}
              </button>
              {formats.map((ext) => {
                const { Icon, className } = formatIconOf(ext);
                return (
                  <button
                    key={ext}
                    type="button"
                    onClick={() => setExtFilter((cur) => (cur === ext ? null : ext))}
                    className={cn(
                      'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-10',
                      activeExt === ext
                        ? 'bg-edge/[0.12] text-neutral-100'
                        : 'text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-300',
                    )}
                  >
                    <Icon className={cn('h-3 w-3', className)} />
                    .{ext}
                    <span className="tabular-nums text-neutral-600">{formatCounts.get(ext)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {data.items.length === 0 && data.historyCount === 0 && (
        <p className="p-4 text-center text-11 text-neutral-500">{t('tasks.outputsEmpty')}</p>
      )}
      {noMatches && <p className="p-4 text-center text-11 text-neutral-500">{t('tasks.outputsNoMatch')}</p>}
      {renderGroup(t('tasks.outputsProject'), projectItems)}
      {renderGroup(t('tasks.outputsExternal'), externalItems)}
      {(data.historyCount > 0 || historyItems.length > 0) && (
        <div className="mt-1">
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className="flex w-full items-center gap-1 px-2 py-1.5 text-10 font-medium text-neutral-400 hover:text-neutral-200"
          >
            {showHistory ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            {t('tasks.outputsHistory')} ({searching ? historyItems.length : data.historyCount})
          </button>
          {showHistory && (
            <div>
              {historyQuery.isPending ? (
                <p className="px-3 py-2 text-10 text-neutral-500">{t('tasks.outputsLoading')}</p>
              ) : (
                renderTree(historyItems)
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
