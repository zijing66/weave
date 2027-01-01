import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, ChevronDown, ChevronRight, ChevronUp, Eye, FileCode, Folder, FolderOpen, Search } from 'lucide-react';
import { api, type SessionArtifact } from '@/lib/api';
import { menuPos } from '@/lib/font-scale';
import { useTheme } from '@/lib/theme';
import { errorText } from '@/lib/action-feedback';
import { copyText } from '@/lib/clipboard';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { useToast } from '@/components/Toast';
import { useSessionArtifacts } from './use-session-artifacts';
import { COARSE_RANGE_KEYS, matchesTimeRange, RANGE_LABEL, type CoarseRangeKey } from './time-range';
import { exportMarkdownArtifactHtml } from './outputs-export';
import { ArtifactDetail } from './output-detail';
import {
  buildArtifactForest,
  collapsedDirKey,
  collectDirKeys,
  compactStamp,
  defaultCollapsedKeys,
  formatIconOf,
  isMarkdown,
  loadOutputsTreeCollapsed,
  loadOutputsViewState,
  mtimeOf,
  saveOutputsTreeCollapsed,
  saveOutputsViewState,
  sizeText,
  type DirNode,
  type OutputsSortMode,
} from './outputs-tree';

function normalizePath(raw: string): string {
  const s = raw.replace(/\\/g, '/');
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

function relativePathOf(root: string | null, abs: string): string {
  const target = normalizePath(abs);
  if (!root) return target;
  const base = normalizePath(root);
  if (base === '/') return target.replace(/^\/+/, '');
  if (!base) return target;
  const win = /^[A-Za-z]:/.test(target) || /^[A-Za-z]:/.test(base);
  const a = target.split('/');
  const b = base.split('/');
  if (win && a[0]!.toLowerCase() !== b[0]!.toLowerCase()) return target;
  let i = 0;
  while (i < a.length && i < b.length && (win ? a[i]!.toLowerCase() === b[i]!.toLowerCase() : a[i] === b[i])) i += 1;
  if (i === a.length && i === b.length) return '.';
  return [...Array(Math.max(0, b.length - i)).fill('..'), ...a.slice(i)].join('/');
}

function nativePath(raw: string): string {
  return /^[A-Za-z]:\//.test(raw) ? raw.replace(/\//g, '\\') : raw;
}

function IndentGuides({ depth }: { depth: number }) {
  return (
    <>
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 w-px bg-edge/[0.12]"
          style={{ left: 12 + level * 12 }}
        />
      ))}
    </>
  );
}

type OutputsContextTarget =
  | { kind: 'file'; artifact: SessionArtifact }
  | { kind: 'dir'; absolutePath: string; name: string };

export function OutputsPanel({
  sessionId,
  projectId,
  mobileBackRef,
}: {
  sessionId: string;
  projectId: number;
  mobileBackRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const t = useT();
  const toast = useToast();
  const theme = useTheme();
  const query = useSessionArtifacts(sessionId);
  const projects = useQuery(PROJECTS_QUERY).data ?? [];
  const projectPath = projects.find((p) => p.id === projectId)?.path ?? null;
  const [viewInit] = useState(() => loadOutputsViewState(sessionId));
  const [hydratedFor, setHydratedFor] = useState(sessionId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; target: OutputsContextTarget } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const [historyOpen, setHistoryOpen] = useState(viewInit?.historyOpen ?? false);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => loadOutputsTreeCollapsed(sessionId) ?? new Set(),
  );
  const [expandedNames, setExpandedNames] = useState<Set<string>>(new Set());
  const [timeSort, setTimeSort] = useState<OutputsSortMode>(viewInit?.timeSort ?? 'default');
  const [range, setRange] = useState<CoarseRangeKey>(viewInit?.range ?? 'all');
  const defaultCollapsedFor = useRef<string | null>(
    loadOutputsTreeCollapsed(sessionId) ? sessionId : null,
  );
  const historyCollapsedFor = useRef<string | null>(null);
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const restoreOnBackRef = useRef<{ artifactId: string; scrollTop: number; scrollLeft: number } | null>(null);

  const openArtifact = (artifactId: string): void => {
    const el = treeScrollRef.current;
    restoreOnBackRef.current = {
      artifactId,
      scrollTop: el?.scrollTop ?? 0,
      scrollLeft: el?.scrollLeft ?? 0,
    };
    setSelectedId(artifactId);
  };

  useLayoutEffect(() => {
    if (selectedId !== null) return;
    const restore = restoreOnBackRef.current;
    if (!restore) return;
    restoreOnBackRef.current = null;
    const scroller = treeScrollRef.current;
    if (scroller) {
      scroller.scrollTop = restore.scrollTop;
      scroller.scrollLeft = restore.scrollLeft;
      const target = scroller.querySelector<HTMLButtonElement>(
        `[data-artifact-id="${CSS.escape(restore.artifactId)}"]`,
      );
      target?.focus({ preventScroll: true });
    }
  }, [selectedId]);
  const [search, setSearch] = useState(viewInit?.search ?? '');
  const [extFilter, setExtFilter] = useState<string | null>(viewInit?.extFilter ?? null);
  const searching = search.trim().length > 0;
  const filtering = searching || extFilter !== null || range !== 'all';
  const historyQuery = useSessionArtifacts(sessionId, { history: true, enabled: historyOpen || filtering });
  const data = query.data;
  const selected =
    data?.items.find((a) => a.artifactId === selectedId) ??
    historyQuery.data?.history?.find((a) => a.artifactId === selectedId) ??
    data?.history?.find((a) => a.artifactId === selectedId) ??
    null;

  useEffect(() => {
    const stored = loadOutputsTreeCollapsed(sessionId);
    defaultCollapsedFor.current = stored ? sessionId : null;
    historyCollapsedFor.current = null;
    setCollapsed(stored ?? new Set());
    setExpandedNames(new Set());
  }, [sessionId]);

  useEffect(() => {
    if (hydratedFor === sessionId) return;
    const view = loadOutputsViewState(sessionId);
    setSearch(view?.search ?? '');
    setExtFilter(view?.extFilter ?? null);
    setRange(view?.range ?? 'all');
    setTimeSort(view?.timeSort ?? 'default');
    setHistoryOpen(view?.historyOpen ?? false);
    setHydratedFor(sessionId);
  }, [sessionId, hydratedFor]);

  useEffect(() => {
    if (hydratedFor !== sessionId) return;
    saveOutputsViewState(sessionId, { search, extFilter, range, timeSort, historyOpen });
  }, [hydratedFor, sessionId, search, extFilter, range, timeSort, historyOpen]);

  useEffect(() => {
    if (defaultCollapsedFor.current !== sessionId) return;
    saveOutputsTreeCollapsed(sessionId, collapsed);
  }, [collapsed, sessionId]);

  useEffect(() => {
    if (!data || defaultCollapsedFor.current === sessionId) return;
    defaultCollapsedFor.current = sessionId;
    const defaults = new Set<string>();
    const addDefaults = (items: SessionArtifact[], group: string): void => {
      defaultCollapsedKeys(buildArtifactForest(items), false, defaults, (key) => collapsedDirKey(group, key));
    };
    addDefaults(data.items.filter((a) => a.scope === 'project'), 'project');
    addDefaults(data.items.filter((a) => a.scope === 'external'), 'external');
    addDefaults(data.history ?? [], 'history');
    setCollapsed(defaults);
  }, [data, sessionId]);

  useEffect(() => {
    if (!historyOpen && !filtering) return;
    const history = historyQuery.data?.history ?? data?.history;
    if (!history || historyCollapsedFor.current === sessionId) return;
    historyCollapsedFor.current = sessionId;
    const defaults = defaultCollapsedKeys(buildArtifactForest(history), false, new Set<string>(), (key) =>
      collapsedDirKey('history', key),
    );
    if (defaults.size > 0) setCollapsed((prev) => new Set([...prev, ...defaults]));
  }, [historyOpen, filtering, historyQuery.data, data, sessionId]);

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

  useEffect(() => {
    if (!ctxMenu) return;
    const close = (e: Event): void => {
      if (ctxMenuRef.current?.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('contextmenu', close, true);
    window.addEventListener('scroll', close, { capture: true, passive: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('contextmenu', close, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [ctxMenu]);

  const exportHtml = (artifact: SessionArtifact): void => {
    setCtxMenu(null);
    void exportMarkdownArtifactHtml({
      sessionId,
      artifact,
      theme,
      labels: {
        user: t('tasks.convRoleUser'),
        assistant: t('tasks.convRoleAssistant'),
        plan: t('tasks.convPlan'),
      },
    })
      .then(() => toast.show('success', t('tasks.outputsHtmlSaved')))
      .catch((e) => toast.show('error', t('tasks.outputsHtmlFailed', { error: errorText(e) })));
  };

  const copyValue = (value: string): void => {
    setCtxMenu(null);
    void copyText(value).then((ok) => {
      toast.show(ok ? 'success' : 'error', ok ? t('tasks.copied') : t('common.copyFailed'));
    });
  };

  const openArtifactContextMenu = (artifact: SessionArtifact) => (e: React.MouseEvent): void => {
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY, target: { kind: 'file', artifact } });
  };

  const openDirContextMenu = (node: DirNode) => (e: React.MouseEvent): void => {
    e.preventDefault();
    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      target: { kind: 'dir', absolutePath: nativePath(node.key), name: node.name || '/' },
    });
  };

  const ctxMenuPortal = ctxMenu
    ? (() => {
        const target = ctxMenu.target;
        const isFile = target.kind === 'file';
        const absolutePath = isFile ? target.artifact.path : target.absolutePath;
        const name = isFile ? target.artifact.name : target.name;
        const relativePath = relativePathOf(projectPath, absolutePath);
        return createPortal(
          <div
            ref={ctxMenuRef}
            style={menuPos(ctxMenu.x, ctxMenu.y, 220, isFile && isMarkdown(target.artifact.ext) ? 160 : 132)}
            className="fixed z-[65] w-52 rounded-lg border border-edge/[0.08] bg-neutral-900 py-1 shadow-mac"
            onContextMenu={(e) => e.preventDefault()}
          >
            <p className="truncate px-3 pb-1 pt-0.5 text-10 text-neutral-500" title={absolutePath}>
              {name}
            </p>
            <button
              type="button"
              onClick={() => copyValue(name)}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
            >
              {t('tasks.outputsCopyName')}
            </button>
            <button
              type="button"
              onClick={() => copyValue(absolutePath)}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
            >
              {t('tasks.outputsCopyAbsPath')}
            </button>
            <button
              type="button"
              onClick={() => copyValue(relativePath)}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
            >
              {t('tasks.outputsCopyRelPath')}
            </button>
            {isFile && isMarkdown(target.artifact.ext) && (
              <button
                type="button"
                onClick={() => exportHtml(target.artifact)}
                className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
              >
                <FileCode className="h-3.5 w-3.5" />
                {t('tasks.convShareHtml')}
              </button>
            )}
          </div>,
          document.body,
        );
      })()
    : null;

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
        <ArtifactDetail sessionId={sessionId} artifact={selected} onMdContextMenu={openArtifactContextMenu(selected)} />
        {ctxMenuPortal}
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
  const now = Date.now();
  const today0 = new Date(now);
  today0.setHours(0, 0, 0, 0);
  const matches = (a: SessionArtifact): boolean =>
    (!needle || a.name.toLowerCase().includes(needle)) &&
    (!activeExt || a.ext.toLowerCase() === activeExt) &&
    (range === 'all' ||
      matchesTimeRange(Date.parse(mtimeOf(a)), range, { now, today0: today0.getTime() }));
  const filteredItems = data.items.filter(matches);
  const projectItems = filteredItems.filter((a) => a.scope === 'project');
  const externalItems = filteredItems.filter((a) => a.scope === 'external');
  const historyItems = (historyQuery.data?.history ?? data.history ?? []).filter(matches);
  const showHistory = historyOpen || filtering;
  const noMatches = filtering && !historyQuery.isPending && filteredItems.length === 0 && historyItems.length === 0;

  const renderRow = (artifact: SessionArtifact, depth: number): ReactElement => {
    const { Icon, className, badgeClassName } = formatIconOf(artifact.ext);
    const expanded = expandedNames.has(artifact.artifactId);
    const toggleExpanded = (): void => {
      setExpandedNames((prev) => {
        const next = new Set(prev);
        if (next.has(artifact.artifactId)) next.delete(artifact.artifactId);
        else next.add(artifact.artifactId);
        return next;
      });
    };
    return (
      <li
        key={artifact.artifactId}
        onContextMenu={openArtifactContextMenu(artifact)}
        className="border-b border-edge/[0.04] text-11"
      >
        <div className="group flex w-full items-center hover:bg-edge/[0.04]">
          <div className="relative flex shrink-0 items-center gap-1 py-1.5" style={{ paddingLeft: 6 + depth * 12 }}>
            <IndentGuides depth={depth} />
            <Icon className={cn('h-3.5 w-3.5 shrink-0', className)} />
            <button
              type="button"
              data-artifact-id={artifact.artifactId}
              onClick={() => openArtifact(artifact.artifactId)}
              className="w-[180px] shrink-0 truncate rounded-sm text-left text-neutral-200 focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue-500/70"
              title={artifact.name}
            >
              {artifact.name}
            </button>
          </div>
          <div className="sticky right-0 z-10 ml-auto flex shrink-0 items-center gap-0.5 bg-neutral-900 px-0.5 py-1.5">
            <span
              className={cn(
                'inline-flex h-4 w-7 shrink-0 items-center justify-center truncate whitespace-nowrap rounded px-0.5 text-9 uppercase',
                badgeClassName,
              )}
            >
              {artifact.ext ? `.${artifact.ext}` : ''}
            </span>
            <span className="inline-flex h-4 w-12 shrink-0 items-center justify-center whitespace-nowrap rounded bg-violet-500/15 px-0.5 text-9 tabular-nums text-violet-300">
              {sizeText(artifact.size)}
            </span>
            <span className="inline-flex h-4 w-16 shrink-0 items-center justify-center whitespace-nowrap rounded bg-amber-500/15 px-0.5 text-9 tabular-nums text-amber-300">
              {compactStamp(mtimeOf(artifact))}
            </span>
            <span className="flex w-14 shrink-0 items-center justify-end">
              <Tooltip label={t('tasks.outputsPreview')}>
                <button
                  type="button"
                  aria-label={t('tasks.outputsPreview')}
                  onClick={() => openArtifact(artifact.artifactId)}
                  className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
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
                  className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200 disabled:opacity-40"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
              <Tooltip label={t(expanded ? 'tasks.outputsCollapseName' : 'tasks.outputsExpandName')}>
                <button
                  type="button"
                  aria-label={t(expanded ? 'tasks.outputsCollapseName' : 'tasks.outputsExpandName')}
                  aria-expanded={expanded}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpanded();
                  }}
                  className="rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
                >
                  {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                </button>
              </Tooltip>
            </span>
          </div>
        </div>
        {expanded && (
          <div
            className="border-t border-edge/[0.04] bg-neutral-950/40 py-1.5 pr-2 text-10"
            style={{ paddingLeft: 6 + depth * 12 + 18 }}
          >
            <p className="break-all text-neutral-200">{artifact.name}</p>
            <p className="mt-0.5 break-all text-neutral-500">{artifact.path}</p>
          </div>
        )}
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

  const nodeTime = (node: DirNode): number => {
    const t = Date.parse(node.latest);
    return Number.isFinite(t) ? t : 0;
  };
  const fileTime = (file: SessionArtifact): number => {
    const t = Date.parse(mtimeOf(file));
    return Number.isFinite(t) ? t : 0;
  };
  const compareTime = (a: number, b: number): number =>
    timeSort === 'asc' ? a - b : b - a;

  const renderNode = (node: DirNode, depth: number, group: string): ReactElement => {
    const collapseKey = collapsedDirKey(group, node.key);
    const open = !collapsed.has(collapseKey);
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    const files = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    const children: Array<{ key: string; at: number; name: string; node: ReactElement }> = !open
      ? []
      : timeSort === 'default'
        ? [
            ...dirs.map((child) => ({
              key: `d:${child.key}`,
              at: 0,
              name: child.name,
              node: renderNode(child, depth + 1, group),
            })),
            ...files.map((file) => ({
              key: `f:${file.artifactId}`,
              at: 0,
              name: file.name,
              node: renderRow(file, depth + 1),
            })),
          ]
        : [
            ...dirs.map((child) => ({
              key: `d:${child.key}`,
              at: nodeTime(child),
              name: child.name,
              node: renderNode(child, depth + 1, group),
            })),
            ...files.map((file) => ({
              key: `f:${file.artifactId}`,
              at: fileTime(file),
              name: file.name,
              node: renderRow(file, depth + 1),
            })),
          ].sort((a, b) => compareTime(a.at, b.at) || a.name.localeCompare(b.name));
    return (
      <li key={collapseKey} className="list-none">
        <button
          type="button"
          onClick={() => toggleDir(collapseKey)}
          onContextMenu={openDirContextMenu(node)}
          className="relative flex w-max min-w-0 items-center gap-1 py-1 pr-2 text-left text-10 text-neutral-400 hover:bg-edge/[0.04]"
          style={{ paddingLeft: 6 + depth * 12 }}
        >
          <IndentGuides depth={depth} />
          {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
          <Folder className="h-3 w-3 shrink-0 text-amber-400/70" />
          <span className="min-w-0 max-w-[180px] truncate" title={node.key}>
            {node.name || '/'}
          </span>
          <span className="shrink-0 rounded bg-violet-500/15 px-1 text-9 tabular-nums text-violet-300">
            {node.count}
          </span>
          <span className="shrink-0 whitespace-nowrap rounded bg-amber-500/15 px-1 text-9 tabular-nums text-amber-300">
            {node.latest ? compactStamp(node.latest) : ''}
          </span>
        </button>
        {open && children.length > 0 && <ul className="m-0 list-none p-0">{children.map((child) => child.node)}</ul>}
      </li>
    );
  };

  const renderTree = (items: SessionArtifact[], group: string): ReactElement | null => {
    const roots = buildArtifactForest(items);
    const sorted = [...roots].sort((a, b) => {
      if (timeSort === 'default') return a.name.localeCompare(b.name);
      return compareTime(nodeTime(a), nodeTime(b)) || a.name.localeCompare(b.name);
    });
    return sorted.length > 0 ? (
      <ul className="m-0 list-none p-0">{sorted.map((root) => renderNode(root, 0, group))}</ul>
    ) : null;
  };

  const renderGroup = (title: string, items: SessionArtifact[], group: string): ReactElement | null => {
    if (items.length === 0) return null;
    return (
      <div>
        <div className="sticky top-6 z-10 flex items-center gap-1 bg-neutral-950/90 px-2 py-1 text-10 font-medium text-neutral-400 backdrop-blur">
          {title} ({items.length})
        </div>
        {renderTree(items, group)}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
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
                collectDirKeys(buildArtifactForest(projectItems), keys, (key) => collapsedDirKey('project', key));
                collectDirKeys(buildArtifactForest(externalItems), keys, (key) => collapsedDirKey('external', key));
                collectDirKeys(buildArtifactForest(historyItems), keys, (key) => collapsedDirKey('history', key));
                setCollapsed(keys);
              }}
              className="shrink-0 rounded px-1.5 py-0.5 text-10 text-neutral-400 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              {t('tasks.outputsCollapseAll')}
            </button>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {COARSE_RANGE_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setRange(key)}
                className={cn(
                  'rounded px-1.5 py-0.5 text-10',
                  range === key
                    ? 'bg-edge/[0.12] text-neutral-100'
                    : 'text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-300',
                )}
              >
                {t(RANGE_LABEL[key])}
              </button>
            ))}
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
      <div ref={treeScrollRef} className="min-h-0 flex-1 overflow-auto">
        <div className="w-max min-w-full">
          {(data.items.length > 0 || data.historyCount > 0) && (
            <div className="sticky top-0 z-20 flex h-6 w-full shrink-0 items-center border-b border-edge/[0.06] bg-neutral-950/90 text-9 text-neutral-500 backdrop-blur">
              <span className="min-w-0 flex-1 px-2">{t('tasks.outputsColumnName')}</span>
              <div className="sticky right-0 z-30 flex shrink-0 items-center gap-0.5 bg-neutral-950/90 px-0.5 backdrop-blur">
                <span className="w-7 text-center">{t('tasks.outputsDetailsExt')}</span>
                <span className="w-12 text-center">{t('tasks.outputsDetailsSize')}</span>
                <Tooltip label={t('tasks.outputsSortTime')}>
                  <button
                    type="button"
                    onClick={() =>
                      setTimeSort((cur) => (cur === 'default' ? 'asc' : cur === 'asc' ? 'desc' : 'default'))
                    }
                    className={cn(
                      'inline-flex h-4 w-16 shrink-0 items-center justify-center gap-0.5 rounded hover:bg-edge/[0.08] hover:text-neutral-200',
                      timeSort !== 'default' && 'text-neutral-200',
                    )}
                  >
                    {t('tasks.outputsColumnTime')}
                    {timeSort === 'asc' ? (
                      <ArrowUp className="h-3 w-3" />
                    ) : timeSort === 'desc' ? (
                      <ArrowDown className="h-3 w-3" />
                    ) : (
                      <ArrowUpDown className="h-3 w-3 opacity-50" />
                    )}
                  </button>
                </Tooltip>
                <span className="w-14" />
              </div>
            </div>
          )}
          {renderGroup(t('tasks.outputsProject'), projectItems, 'project')}
          {renderGroup(t('tasks.outputsExternal'), externalItems, 'external')}
          {(data.historyCount > 0 || historyItems.length > 0) && (
            <div className="mt-1">
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                className="flex w-full items-center gap-1 px-2 py-1.5 text-10 font-medium text-neutral-400 hover:text-neutral-200"
              >
                {showHistory ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                {t('tasks.outputsHistory')} ({filtering ? historyItems.length : data.historyCount})
              </button>
              {showHistory && (
                <div>
                  {historyQuery.isPending ? (
                    <p className="px-3 py-2 text-10 text-neutral-500">{t('tasks.outputsLoading')}</p>
                  ) : (
                    renderTree(historyItems, 'history')
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {ctxMenuPortal}
    </div>
  );
}
