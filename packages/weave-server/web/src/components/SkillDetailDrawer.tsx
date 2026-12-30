import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import {
  X,
  FileText,
  FileCode,
  Trash2,
  Folder,
  Globe,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  ChevronsDownUp,
} from 'lucide-react';
import {
  api,
  skillSourceRuntime,
  type AssetAgent,
  type AssetEntry,
  type AssetChangeEvent,
  type AssetScope,
  type GlobalSkillSource,
} from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { cn, tildePath } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { splitFrontmatter } from '@/lib/markdown';
import { useBackPop } from '@/lib/back-pop';
import { subscribeFrame } from '@/lib/sse';
import { FrontmatterCard } from '@/components/FrontmatterCard';
import { MobileFadePanels } from '@/components/FileColumnsBrowser';
import { Resizer } from '@/components/Resizer';
import { useUiMode } from '@/lib/ui-mode';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { DownloadButton } from '@/components/ui/download-button';
import { globalSkillDownloadUrl, libraryAssetDownloadUrl, projectAssetDownloadUrl } from '@/lib/file-download';

type FileNode = { type: 'file'; file: AssetEntry };
type DirNode = { type: 'dir'; name: string; path: string; children: TreeNode[] };
type TreeNode = FileNode | DirNode;

/** 抽屉宽比例（0–1，相对视口宽）的持久记忆：存比例不存 px——窗口尺寸变了
 *  拖出的布局照样成立；px 按比例现算，不设范围限制。 */
const DRAWER_W_KEY = 'weave:skill-drawer-w';
const DRAWER_W_DEFAULT_RATIO = 720 / 1280;

/** 项目级 skill 文件的 `<harness-root>/skills/<name>/` 前缀（首段 = harness 落面根，
 *  不写死具体 harness 目录）。 */
const SKILL_PREFIX_RE = /^[^/]+\/skills\/[^/]+\//;

function lastSegment(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? relPath : relPath.slice(i + 1);
}

/** Build a sorted file tree from flat asset entries. Directories come before
 * files at every level; SKILL.md sorts first among files; the rest
 * alphabetically. Each directory carries its path (relative to the skill root)
 * as a stable collapse key. */
function buildFileTree(files: AssetEntry[]): TreeNode[] {
  const root: DirNode = { type: 'dir', name: '', path: '', children: [] };
  for (const file of files) {
    const rel = file.relPath.replace(SKILL_PREFIX_RE, '');
    const parts = rel.split('/');
    let node = root;
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      acc = acc ? `${acc}/${part}` : part;
      if (i === parts.length - 1) {
        node.children.push({ type: 'file', file });
      } else {
        let dir = node.children.find((c): c is DirNode => c.type === 'dir' && c.name === part);
        if (!dir) {
          dir = { type: 'dir', name: part, path: acc, children: [] };
          node.children.push(dir);
        }
        node = dir;
      }
    }
  }
  const sort = (dir: DirNode) => {
    dir.children.sort((a, b) => {
      const aDir = a.type === 'dir';
      const bDir = b.type === 'dir';
      if (aDir !== bDir) return aDir ? -1 : 1;
      if (a.type === 'file' && b.type === 'file') {
        const aMd = a.file.relPath.endsWith('/SKILL.md') ? 0 : 1;
        const bMd = b.file.relPath.endsWith('/SKILL.md') ? 0 : 1;
        if (aMd !== bMd) return aMd - bMd;
      }
      const aName = a.type === 'file' ? lastSegment(a.file.relPath) : a.name;
      const bName = b.type === 'file' ? lastSegment(b.file.relPath) : b.name;
      return aName.localeCompare(bName);
    });
    dir.children.forEach((c) => {
      if (c.type === 'dir') sort(c);
    });
  };
  sort(root);
  return root.children;
}

/** Recursive renderer for the file tree. Directories collapse by path key;
 * files select into the preview pane. */
function FileTreeNode({
  node,
  depth,
  selectedRel,
  onSelect,
  collapsed,
  onToggle,
  home,
}: {
  node: TreeNode;
  depth: number;
  selectedRel: string | undefined;
  onSelect: (f: AssetEntry) => void;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  /** 用户家目录：tooltip 的 absPath 显示成 `~/…` 形；null = 原样。 */
  home: string | null;
}) {
  const pad = 8 + depth * 12;
  if (node.type === 'file') {
    const active = selectedRel === node.file.relPath;
    const isMd = node.file.relPath.endsWith('/SKILL.md');
    return (
      <Tooltip label={tildePath(node.file.absPath, home)} className="w-full">
        <button
          onClick={() => onSelect(node.file)}
          style={{ paddingLeft: pad }}
          className={cn(
            'w-full flex items-center gap-1.5 rounded-md py-1 pr-1.5 text-left text-xs font-mono truncate [&_svg]:pointer-events-none',
            active
              ? 'bg-neutral-800 text-neutral-100'
              : 'text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50',
          )}
        >
        {isMd ? (
          <FileText className="h-3 w-3 shrink-0 text-blue-400" />
        ) : (
          <FileCode className="h-3 w-3 shrink-0 text-neutral-500" />
        )}
        <span className="truncate">{lastSegment(node.file.relPath)}</span>
        </button>
      </Tooltip>
    );
  }
  const isCollapsed = collapsed.has(node.path);
  return (
    <div>
      <button
        onClick={() => onToggle(node.path)}
        style={{ paddingLeft: pad }}
        className="w-full flex items-center gap-1.5 rounded-md py-1 pr-1.5 text-left text-xs text-neutral-300 hover:bg-neutral-800/50"
      >
        {isCollapsed ? (
          <ChevronRight className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronDown className="h-3 w-3 shrink-0" />
        )}
        <Folder className="h-3 w-3 shrink-0 text-neutral-500" />
        <span className="truncate">{node.name}</span>
      </button>
      {!isCollapsed &&
        node.children.map((c) => (
          <FileTreeNode
            key={c.type === 'dir' ? c.path : c.file.relPath}
            node={c}
            depth={depth + 1}
            selectedRel={selectedRel}
            onSelect={onSelect}
            collapsed={collapsed}
            onToggle={onToggle}
            home={home}
          />
        ))}
    </div>
  );
}

/**
 * Right-side drawer showing one installed skill's full detail: scope, file
 * count, status badges, a file list and a live preview of the selected file
 * (SKILL.md renders as markdown + frontmatter; other files as plain text).
 */
export function SkillDetailDrawer({
  projectId,
  name,
  scope,
  source,
  pluginKey,
  agent,
  files,
  readOnly,
  outdated,
  custom,
  onUninstall,
  onClose,
  home,
  market,
  footerHint,
}: {
  projectId: number;
  name: string;
  scope: AssetScope;
  /** 用户家目录：文件树 tooltip 的 `~/…` 显示形；null = 原样。 */
  home: string | null;
  /** Global-skill origin (required to fetch global files). */
  source?: GlobalSkillSource;
  /** `plugin@marketplace` for plugin-sourced global skills. */
  pluginKey?: string;
  /** Runtime surface of a project-scope skill (drives the footer hint). */
  agent?: AssetAgent;
  /** Project-scope asset entries (files inside the project skill directory).
   * Global rows ignore this and fetch via listGlobalSkillFiles. */
  files: AssetEntry[];
  /** Read-only context (a global skill opened from the project view): no
   * uninstall — global config is not changed from a project. */
  readOnly?: boolean;
  outdated: boolean;
  custom: boolean;
  onUninstall: () => void;
  onClose: () => void;
  /** 市场通道：文件取市场库副本（listLibraryAssetFiles / readLibraryAssetFile）。
   *  设置时三种取数通道并存：market 优先，其次 global，最后 project files。 */
  market?: { libraryId: number; rel: string };
  /** 覆写底部提示（市场态带库来源，资源管理三态提示不适用）。 */
  footerHint?: string;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const isDesktop = useUiMode().layout === 'desktop';
  // 抽屉宽（比例 × 视口宽，localStorage 存比例）：拖左缘分隔条调整；<lg 恒全宽。
  const [drawerRatio, setDrawerRatio] = useState<number>(() => {
    const v = Number(localStorage.getItem(DRAWER_W_KEY));
    return Number.isFinite(v) && v > 0 && v < 1 ? v : DRAWER_W_DEFAULT_RATIO;
  });
  const drawerW = Math.round(drawerRatio * window.innerWidth);
  useEffect(() => localStorage.setItem(DRAWER_W_KEY, String(drawerRatio)), [drawerRatio]);
  const isGlobal = scope === 'user' && !!source;
  const isMarket = !!market;
  // Global rows start with no files and fetch them (follows symlinks).
  const [fileList, setFileList] = useState<AssetEntry[]>(files);
  const [selected, setSelected] = useState<AssetEntry | null>(() => {
    const skillMd = files.find((f) => f.relPath.endsWith('/SKILL.md'));
    return skillMd ?? files[0] ?? null;
  });
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Esc / 移动端返回手势 = 关抽屉（市场态抽屉盖在市场页上，返回先收抽屉）。
  useBackPop(true, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  // Bumped by the live watcher when the open file changes on disk.
  const [refreshNonce, setRefreshNonce] = useState(0);
  // Keeps the watcher's match target current without re-subscribing.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const tree = useMemo(() => buildFileTree(fileList), [fileList]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = (path: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  // Every directory path in the tree — used by expand/collapse-all.
  const allDirPaths = useMemo(() => {
    const out: string[] = [];
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.type === 'dir') {
          out.push(n.path);
          walk(n.children);
        }
      }
    };
    walk(tree);
    return out;
  }, [tree]);
  const anyCollapsed = collapsed.size > 0;
  /** One button that flips between expand-all and collapse-all. */
  const toggleAll = () =>
    anyCollapsed ? setCollapsed(new Set()) : setCollapsed(new Set(allDirPaths));
  // <lg 抽屉不分屏（宽度不够）：文件列表 / 预览两态切换，点文件进预览。
  const [mobilePane, setMobilePane] = useState<'list' | 'preview'>('list');
  const selectFile = (f: AssetEntry) => {
    setSelected(f);
    setMobilePane('preview');
  };

  // Fetch the global skill's file list (symlinks resolved server-side), then
  // default-select SKILL.md. Project rows already have their files passed in.
  // Market rows fetch from the library copy (server-confined to lib root + rel).
  // 依赖只取 market 的原始值字段——调用方传内联字面量时对象身份每渲染都变，
  // 依赖对象会把列表/内容反复重拉。
  const marketLibraryId = market?.libraryId;
  const marketRel = market?.rel;
  useEffect(() => {
    if (isMarket && marketLibraryId !== undefined && marketRel !== undefined) {
      let cancelled = false;
      api
        .listLibraryAssetFiles(marketLibraryId, marketRel)
        .then((list) => {
          if (cancelled) return;
          setFileList(list);
          const md = list.find((f) => f.relPath.endsWith('/SKILL.md'));
          setSelected((prev) => prev ?? md ?? list[0] ?? null);
        })
        .catch((e) => {
          if (!cancelled) setError(String(e));
        });
      return () => {
        cancelled = true;
      };
    }
    if (!isGlobal) return;
    let cancelled = false;
    api
      .listGlobalSkillFiles(projectId, { source: source!, name, pluginKey })
      .then((list) => {
        if (cancelled) return;
        setFileList(list);
        const md = list.find((f) => f.relPath.endsWith('/SKILL.md'));
        setSelected((prev) => prev ?? md ?? list[0] ?? null);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, isMarket, isGlobal, marketLibraryId, marketRel, source, name, pluginKey]);

  useEffect(() => {
    if (!selected) {
      setContent(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setContent(null);
    setError(null);
    const req = isMarket
      ? api.readLibraryAssetFile(marketLibraryId!, marketRel!, selected.relPath)
      : isGlobal
        ? api.readGlobalSkillFile(projectId, {
            source: source!,
            name,
            pluginKey,
            path: selected.relPath,
          })
        : api.readFile(projectId, selected.relPath);
    req
      .then((f) => {
        if (!cancelled) setContent(f.content);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, isMarket, isGlobal, marketLibraryId, marketRel, source, name, pluginKey, selected, refreshNonce]);

  // Live watch (global only): the daemon watches the personal skill roots
  // (following symlinks), so edits to a symlinked skill's ORIGINAL files push
  // events here. A match on the open file's absPath re-fetches the preview.
  // 走全站共享的那条 SSE（lib/sse）——不再自己 new 一条 EventSource。
  useEffect(() => {
    if (!isGlobal) return;
    return subscribeFrame<AssetChangeEvent>('asset', (change) => {
      const sel = selectedRef.current;
      if (sel && change.absPath === sel.absPath) setRefreshNonce((n) => n + 1);
    });
  }, [isGlobal]);

  const isMarkdown = selected?.relPath.toLowerCase().endsWith('.md') ?? false;
  const parsed = content != null && isMarkdown ? splitFrontmatter(content) : null;
  const isPlugin = source?.endsWith('-plugin') ?? false;
  const runtimeLabel = source ? catalog.labelOf(skillSourceRuntime(source)) : '';
  // 项目级 skill 的落面根目录（footer 提示用）：取服务端给的 relPath 首段，不写死。
  const skillRoot = files[0]?.relPath.split('/')[0] ?? '';
  const downloadUrl = !selected
    ? null
    : isMarket
      ? libraryAssetDownloadUrl(marketLibraryId!, marketRel!, selected.relPath)
      : isGlobal
        ? globalSkillDownloadUrl(projectId, {
            source: source!,
            name,
            pluginKey,
            path: selected.relPath,
          })
        : projectAssetDownloadUrl(projectId, selected.relPath);
  const downloadName = selected ? lastSegment(selected.relPath) : '';

  return (
    <div
      className="absolute right-0 top-0 h-full w-full lg:w-[min(720px,88%)] z-30 flex flex-col frosted-strong border-l border-edge/[0.08] shadow-mac"
      style={isDesktop ? { width: drawerW } : undefined}
    >
      {/* 左缘拖动（仅桌面）：右锚定抽屉——鼠标向左（delta 负）= 变宽，取负号 */}
      {isDesktop && (
        <Resizer
          onResize={(d) => setDrawerRatio((r) => Math.min(0.95, Math.max(0.02, r - d / window.innerWidth)))}
          className="absolute left-0 top-0 h-full"
          title={t('app.resizeDrawer')}
        />
      )}
      {/* Header */}
      <div className="flex items-center gap-2 p-3 border-b border-edge/[0.06] max-lg:flex-wrap">
        <FileCode className="h-4 w-4 shrink-0 text-blue-400" />
        <span className="text-sm font-semibold truncate">{name}</span>
        {/* 注册键 name@marketplace——@后 = 所属市场 = 插件的 namespace */}
        {pluginKey && (
          <Tooltip label={t('skillGrid.keyTip')}>
            <span className="shrink-0 font-mono text-10 text-neutral-500">
              {pluginKey}
            </span>
          </Tooltip>
        )}
        {scope === 'project' ? (
          <Badge variant="default">project</Badge>
        ) : (
          <>
            <Badge variant="skill">global</Badge>
            {readOnly && <Badge variant="settings">{t('skillDetail.readOnly')}</Badge>}
          </>
        )}
        {isGlobal && (
          <>
            <Badge variant={isPlugin ? 'mcp' : 'skill'}>
              {isPlugin ? t('skillDetail.plugin') : t('skillDetail.local')}
            </Badge>
            <Badge variant="other">{runtimeLabel}</Badge>
          </>
        )}
        <Badge>{t('skillDetail.fileCount', { n: fileList.length })}</Badge>
        {outdated && <Badge variant="warning">{t('skillDetail.update')}</Badge>}
        {custom && <Badge variant="other">{t('skillDetail.custom')}</Badge>}
        <div className="ml-auto flex items-center gap-2 shrink-0">
          {downloadUrl && <DownloadButton url={downloadUrl} name={downloadName} />}
          {!readOnly && (
            /* 无按钮三态：App 侧 onUninstall 即关抽屉（组件随卸载卸载），且失败
               toast 已由 App 的 *Safely 包装兜底——此处再发成功 toast 会与真实
               结果脱节（fire-and-forget），成功由列表行消失呈现。 */
            <Tooltip label={t('skillDetail.uninstallTitle')}>
              <button
                onClick={onUninstall}
                className="text-neutral-500 hover:text-red-400 [&_svg]:pointer-events-none"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </Tooltip>
          )}
          <button onClick={onClose} className="text-neutral-500 hover:text-neutral-300">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Body: file list + preview。桌面（≥lg）左右分屏；<lg 不分屏——MobileFadePanels
          两态（文件列表 ↔ 预览），点文件进预览，与文件选择器同一套窄屏文法。 */}
      <div className="flex flex-1 overflow-hidden">
        {isDesktop ? (
          <>
            <aside className="w-56 shrink-0 border-r border-edge/[0.06] overflow-y-auto p-2 space-y-0.5">
              {tree.length > 0 && (
                <div className="flex items-center gap-1 pb-1.5 mb-1 border-b border-edge/[0.06]">
                  <Tooltip
                    label={
                      anyCollapsed
                        ? t('skillDetail.expandAllDirs')
                        : t('skillDetail.collapseAllDirs')
                    }
                  >
                    <button
                      onClick={toggleAll}
                      className="inline-flex items-center gap-1 rounded-full border border-neutral-600/50 bg-neutral-800 text-neutral-400 px-1.5 py-0.5 text-10 hover:bg-neutral-700 [&_svg]:pointer-events-none"
                    >
                      {anyCollapsed ? (
                        <ChevronsUpDown className="h-2.5 w-2.5" />
                      ) : (
                        <ChevronsDownUp className="h-2.5 w-2.5" />
                      )}
                      {anyCollapsed ? t('skillDetail.expandAll') : t('skillDetail.collapseAll')}
                    </button>
                  </Tooltip>
                </div>
              )}
              {tree.length === 0 && (
                <p className="text-xs text-neutral-600">
                  {isGlobal ? t('common.loading') : t('skillDetail.noFiles')}
                </p>
              )}
              {tree.map((node) => (
                <FileTreeNode
                  key={node.type === 'dir' ? node.path : node.file.relPath}
                  node={node}
                  depth={0}
                  selectedRel={selected?.relPath}
                  onSelect={setSelected}
                  collapsed={collapsed}
                  onToggle={toggle}
                  home={home}
                />
              ))}
            </aside>

            <div className="flex-1 overflow-y-auto p-4">
          {error && <p className="text-red-400 text-xs">{error}</p>}
          {content == null && !error && (
            <p className="text-xs text-neutral-500">{t('common.loading')}</p>
          )}
          {parsed && (
            <>
              {parsed.frontmatter && <FrontmatterCard data={parsed.frontmatter} />}
              <div className="prose prose-invert prose-sm max-w-none">
                <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
                  {parsed.body}
                </ReactMarkdown>
              </div>
            </>
          )}
          {content != null && !isMarkdown && (
            <pre className="text-xs font-mono text-neutral-300 whitespace-pre-wrap break-all bg-neutral-900 rounded-md p-3 border border-edge/[0.06]">
              {content}
            </pre>
          )}
          {selected?.relPath.endsWith('/SKILL.md') && content === '' && (
            <p className="text-xs text-neutral-600">{t('skillDetail.emptySkillMd')}</p>
          )}
            </div>
          </>
        ) : (
          <MobileFadePanels active={mobilePane} hasLeft={false}>
            <div className="hidden" />
            <aside className="overflow-y-auto p-2 space-y-0.5">
              {tree.length > 0 && (
                <div className="flex items-center gap-1 pb-1.5 mb-1 border-b border-edge/[0.06]">
                  <button
                    onClick={toggleAll}
                    className="inline-flex items-center gap-1 rounded-full border border-neutral-600/50 bg-neutral-800 text-neutral-400 px-1.5 py-0.5 text-10 hover:bg-neutral-700 [&_svg]:pointer-events-none"
                  >
                    {anyCollapsed ? (
                      <ChevronsUpDown className="h-2.5 w-2.5" />
                    ) : (
                      <ChevronsDownUp className="h-2.5 w-2.5" />
                    )}
                    {anyCollapsed ? t('skillDetail.expandAll') : t('skillDetail.collapseAll')}
                  </button>
                </div>
              )}
              {tree.length === 0 && (
                <p className="text-xs text-neutral-600">
                  {isGlobal ? t('common.loading') : t('skillDetail.noFiles')}
                </p>
              )}
              {tree.map((node) => (
                <FileTreeNode
                  key={node.type === 'dir' ? node.path : node.file.relPath}
                  node={node}
                  depth={0}
                  selectedRel={selected?.relPath}
                  onSelect={selectFile}
                  collapsed={collapsed}
                  onToggle={toggle}
                  home={home}
                />
              ))}
            </aside>
            <div className="overflow-y-auto p-3">
              {mobilePane === 'preview' && (
                <button
                  onClick={() => setMobilePane('list')}
                  className="mb-2 inline-flex items-center gap-1 rounded-full bg-neutral-800/70 px-2 py-0.5 text-11 text-neutral-300 hover:bg-neutral-700"
                >
                  <ChevronLeft className="h-3 w-3 shrink-0" />
                  {t('skillDetail.backToFiles')}
                </button>
              )}
              {error && <p className="text-red-400 text-xs">{error}</p>}
              {content == null && !error && (
                <p className="text-xs text-neutral-500">{t('common.loading')}</p>
              )}
              {parsed && (
                <>
                  {parsed.frontmatter && <FrontmatterCard data={parsed.frontmatter} />}
                  <div className="prose prose-invert prose-sm max-w-none">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>
                      {parsed.body}
                    </ReactMarkdown>
                  </div>
                </>
              )}
              {content != null && !isMarkdown && (
                <pre className="text-xs font-mono text-neutral-300 whitespace-pre-wrap break-all bg-neutral-900 rounded-md p-3 border border-edge/[0.06]">
                  {content}
                </pre>
              )}
              {selected?.relPath.endsWith('/SKILL.md') && content === '' && (
                <p className="text-xs text-neutral-600">{t('skillDetail.emptySkillMd')}</p>
              )}
            </div>
          </MobileFadePanels>
        )}
      </div>

      {/* Footer hint */}
      <div className="flex items-center gap-2 p-2 border-t border-edge/[0.06] text-11 text-neutral-500">
        {footerHint ? (
          <>
            <Folder className="h-3 w-3" />
            {footerHint}
          </>
        ) : scope === 'project' ? (
          <>
            <Folder className="h-3 w-3" />
            {t('skillDetail.projectScopeHint', {
              root: skillRoot || (agent ? catalog.labelOf(agent) : ''),
            })}
          </>
        ) : readOnly ? (
          <>
            <Globe className="h-3 w-3" />
            {t('skillDetail.globalReadOnlyHint')}
          </>
        ) : isPlugin ? (
          <>
            <Globe className="h-3 w-3" />
            {t('skillDetail.globalPluginHint', { runtime: runtimeLabel })}
          </>
        ) : (
          <>
            <Globe className="h-3 w-3" />
            {t('skillDetail.globalLocalHint', { runtime: runtimeLabel })}
          </>
        )}
      </div>
    </div>
  );
}
