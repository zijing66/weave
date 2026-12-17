import { useMemo, useState } from 'react';
import {
  type AssetAgent,
  type AssetEntry,
  type AssetScope,
  type FileAssetCategory,
  type FileAssetUpdate,
  type InstallCapabilities,
} from '@/lib/api';
import { canUninstall } from '@/lib/install-capabilities';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { cn, tildePath } from '@/lib/utils';
import { BUCKET_ORDER, tagsOf, NAMESPACE_TAG, ROW_TAG_BASE, kindColor } from '@/lib/file-tags';
import { HARNESS_ORDER, harnessUiOf } from '@/lib/harness-meta';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCode,
  FileSymlink,
  FileText,
  Folder,
  Trash2,
} from 'lucide-react';

/** Row model for one installed single-file asset (also the uninstall payload). */
export interface FileAssetRow {
  name: string;
  category: FileAssetCategory;
  relPath: string;
  /** Which harness surface the file lives on. */
  harness?: AssetAgent;
}

/* The 全部 chip is an action, not a kind — primary-blue text on the same
 * grey background as every other chip. */
const ALL_ON = 'text-blue-200';
const ALL_OFF = 'text-neutral-400 hover:text-neutral-300';

/** Grey chip shell — identical for every chip; only the text colour varies. */
const CHIP_BASE =
  'inline-flex items-center gap-1.5 rounded-full border border-transparent bg-neutral-800/60 px-1.5 py-0.5 text-10 font-medium transition-colors duration-150 hover:bg-neutral-700/60';

/** Highlight for a chip in the filtered (selected) state. */
const CHIP_ACTIVE_HL = 'bg-neutral-700 ring-1 ring-blue-500/50 hover:bg-neutral-700';

type FileNode = { type: 'file'; asset: AssetEntry };
type DirNode = {
  type: 'dir';
  name: string;
  path: string;
  children: TreeNode[];
  /** Recursive file count — computed once in buildTree (render is O(1)). */
  fileCount: number;
};
type TreeNode = FileNode | DirNode;

function lastSegment(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? relPath : relPath.slice(i + 1);
}

function fileStem(relPath: string): string {
  return lastSegment(relPath).replace(/\.(md|js)$/u, '');
}

/** Build a sorted tree from flat asset paths. Directories come before files
 * at every level, both alphabetically — the whole project surface (.claude/,
 * .codex/, root instruction files …) in one hierarchy. */
function buildTree(assets: AssetEntry[]): TreeNode[] {
  const root: DirNode = { type: 'dir', name: '', path: '', children: [], fileCount: 0 };
  for (const asset of assets) {
    const parts = asset.relPath.split('/');
    let node = root;
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      acc = acc ? `${acc}/${part}` : part;
      if (i === parts.length - 1) {
        node.children.push({ type: 'file', asset });
      } else {
        let dir = node.children.find((c): c is DirNode => c.type === 'dir' && c.name === part);
        if (!dir) {
          dir = { type: 'dir', name: part, path: acc, children: [], fileCount: 0 };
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
      const aName = a.type === 'file' ? lastSegment(a.asset.relPath) : a.name;
      const bName = b.type === 'file' ? lastSegment(b.asset.relPath) : b.name;
      return aName.localeCompare(bName);
    });
    dir.children.forEach((c) => {
      if (c.type === 'dir') sort(c);
    });
    // 排序后自底向上汇总（与逐层递归计数等价，只算一次）
    dir.fileCount = dir.children.reduce(
      (n, c) => n + (c.type === 'file' ? 1 : c.fileCount),
      0,
    );
  };
  sort(root);
  return root.children;
}

function KindChip({
  kind,
  active,
  onClick,
  children,
}: {
  /** Asset kind — undefined for the 全部 chip (primary-blue action). */
  kind?: string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const text = kind ? kindColor(kind) : { on: ALL_ON, off: ALL_OFF };
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(CHIP_BASE, active && CHIP_ACTIVE_HL, active ? text.on : text.off)}
    >
      {children}
    </button>
  );
}

function AssetTreeNode({
  node,
  depth,
  scope,
  capabilities,
  updateMap,
  collapsed,
  onToggle,
  onOpenFile,
  onUninstall,
  home,
}: {
  node: TreeNode;
  depth: number;
  scope: AssetScope;
  /** 用户家目录（资产路由随行）：tooltip 的 absPath 显示成 `~/…` 形；null = 原样。 */
  home: string | null;
  /** 安装属性矩阵（卸载门控数据源）；未到 = 回落全放行，服务端硬校验兜底。 */
  capabilities?: InstallCapabilities | null;
  /** key = fileStem + category（构建时一次成 Map，避免每行线性 find）。 */
  updateMap?: Map<string, FileAssetUpdate>;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  onOpenFile: (relPath: string) => void;
  /** 缺省 = **只读视图**（不给卸载按钮）：资源管理里文件视图降级为查看用。 */
  onUninstall?: (row: FileAssetRow) => void | Promise<void>;
}) {
  const t = useT();
  const { show } = useToast();
  const fb = useActionFeedback();
  const pad = 8 + depth * 14;

  if (node.type === 'file') {
    const a = node.asset;
    const name = lastSegment(a.relPath);
    const isMd = a.relPath.toLowerCase().endsWith('.md');
    const update = updateMap?.get(`${fileStem(a.relPath)}::${a.category}`);
    // 卸载面按 installScopes 数据行驱动（§6-4）：该 harness 在本 scope 有面
    // 才给卸载按钮（可装处即可卸）；harness 中立路径（无 harness）不猜。
    const uninstallable = a.harness
      ? canUninstall(a.category, a.harness, scope, capabilities)
      : false;
    const tags = tagsOf(a.category, a.relPath);
    const row: FileAssetRow = {
      name: fileStem(a.relPath),
      category: a.category as FileAssetCategory,
      relPath: a.relPath,
      ...(a.harness ? { harness: a.harness } : {}),
    };
    const uninstallKey = `uninstall:${a.relPath}`;
    const uninstallState = fb.stateOf(uninstallKey);
    return (
      <div className="group/row relative">
        <Tooltip
          label={a.isSymlink ? t('fileTree.symlinkTitle', { path: tildePath(a.absPath, home) }) : tildePath(a.absPath, home)}
          className="w-full"
        >
          <button
            type="button"
            onClick={() => onOpenFile(a.relPath)}
            style={{ paddingLeft: pad, paddingRight: 30 }}
            className="w-full flex items-center gap-1.5 rounded-md py-1 text-left text-xs font-mono text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800/50 [&_svg]:pointer-events-none"
          >
          {a.isSymlink ? (
            <FileSymlink className="h-3 w-3 shrink-0 text-amber-400" />
          ) : isMd ? (
            <FileText className="h-3 w-3 shrink-0 text-blue-400" />
          ) : (
            <FileCode className="h-3 w-3 shrink-0 text-neutral-500" />
          )}
          <span className="truncate">{name}</span>
          {/* Agent + kind tags sit AFTER the name (no leading dot): the same
              chip colours as the filter bar, so rows and filters agree. A file
              renders ALL of its tags (mods rows show plugin + mods). */}
          <AgentBadge
            agent={a.harness}
            className="shrink-0 px-1.5 py-0 text-10 font-sans"
          />
          {tags.map((tag) => (
            <span key={tag} className={cn(ROW_TAG_BASE, kindColor(tag).on)}>
              {tag}
            </span>
          ))}
          {/* 所属仓库（服务端给的 namespace）：谁铺的与「这是什么」是两个维度，
              故排在类别 tag 之后、用描边区分，缺省（用户自己写的文件）不显示。 */}
          {a.namespace && (
            <Tooltip label={t('repo.namespaceTip')}>
              <span className={cn(ROW_TAG_BASE, NAMESPACE_TAG)}>
                {a.namespace}
              </span>
            </Tooltip>
          )}
          {update?.outdated && (
            <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-10 font-sans">
              {t('fileTree.update')}
            </Badge>
          )}
          {update?.custom && (
            <Badge variant="other" className="shrink-0 px-1.5 py-0 text-10 font-sans">
              {t('fileTree.custom')}
            </Badge>
          )}
          </button>
        </Tooltip>
        {uninstallable && onUninstall && (
          <Tooltip label={t('fileTree.uninstall', { name })}>
            <button
              type="button"
              disabled={uninstallState === 'loading'}
              onClick={() =>
                void fb.run(
                  uninstallKey,
                  async () => {
                    await onUninstall?.(row);
                    show('success', t('fileTree.uninstalled', { name }));
                  },
                  { fail: (e) => t('errors.uninstallFailed', { error: errorText(e) }) },
                )
              }
              className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-neutral-500 opacity-0 group-hover/row:opacity-100 max-lg:opacity-100 hover:text-red-400 hover:bg-neutral-800 disabled:cursor-not-allowed [&_svg]:pointer-events-none"
            >
              <FeedbackIcon
                state={uninstallState}
                className="h-3 w-3"
                icon={<Trash2 className="h-3 w-3" />}
              />
            </button>
          </Tooltip>
        )}
      </div>
    );
  }

  const isCollapsed = collapsed.has(node.path);
  return (
    <div>
      <button
        type="button"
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
        <span className="text-10 text-neutral-600 tabular-nums">{node.fileCount}</span>
      </button>
      {!isCollapsed &&
        node.children.map((c) => (
          <AssetTreeNode
            key={c.type === 'dir' ? c.path : c.asset.relPath}
            node={c}
            depth={depth + 1}
            scope={scope}
            capabilities={capabilities}
            updateMap={updateMap}
            collapsed={collapsed}
            onToggle={onToggle}
            onOpenFile={onOpenFile}
            onUninstall={onUninstall}
            home={home}
          />
        ))}
    </div>
  );
}

/**
 * The 资源管理 view: every project asset in one file tree (skills, MCP,
 * instructions, commands, agents, workflows, rules, hooks, plugins, mods,
 * settings …), filtered by multi-select type chips — one chip per bucket in
 * `BUCKET_ORDER`; a file matches a selection when ANY of its tags is active
 * (mods files carry both plugin and mods). Clicking a file opens the
 * right-side preview drawer; uninstallable kinds expose a hover trash.
 */
export function FileAssetTree({
  scope,
  assets,
  capabilities,
  updates,
  onUninstall,
  onOpenFile,
  home,
}: {
  /** Which view this tree is in — prefixes the heading (项目 X / 全局 X). */
  scope: AssetScope;
  assets: AssetEntry[];
  /** 用户家目录（资产路由随行）：tooltip 的 absPath 显示成 `~/…` 形；null = 原样。 */
  home: string | null;
  /** 安装属性矩阵——卸载门控数据源（§6-4）。 */
  capabilities?: InstallCapabilities | null;
  /** Update info already filtered to this mode's scope. */
  updates?: FileAssetUpdate[];
  /** 缺省 = 只读视图（不给卸载按钮）。 */
  onUninstall?: (row: FileAssetRow) => void | Promise<void>;
  onOpenFile: (relPath: string) => void;
}) {
  const t = useT();
  // Counts cover every known kind — kinds with no files show as 0-count chips
  // rather than disappearing, so the filter bar always reads the full taxonomy.
  // Multi-tag files (mods) count toward each of their tags.
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const k of BUCKET_ORDER) m.set(k, 0);
    for (const a of assets) {
      for (const tag of tagsOf(a.category, a.relPath)) {
        m.set(tag, (m.get(tag) ?? 0) + 1);
      }
    }
    return m;
  }, [assets]);

  // Multi-select filter: an empty selection means "show everything". Only
  // kinds the taxonomy knows can stay active — anything else self-heals.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const active = useMemo(() => {
    const s = new Set<string>();
    for (const k of selected) if (counts.has(k)) s.add(k);
    return s;
  }, [selected, counts]);
  const visible = useMemo(
    () =>
      active.size
        ? assets.filter((a) => tagsOf(a.category, a.relPath).some((tag) => active.has(tag)))
        : assets,
    [assets, active],
  );

  const tree = useMemo(() => buildTree(visible), [visible]);
  const updateMap = useMemo(() => {
    if (!updates) return undefined;
    const m = new Map<string, FileAssetUpdate>();
    for (const u of updates) m.set(`${u.name}::${u.category}`, u);
    return m;
  }, [updates]);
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

  // Count-descending (ties keep the taxonomy order), so the busiest kinds
  // sit leftmost; future categories sort in by their own counts too.
  const chipKinds = useMemo(() => {
    const rank = new Map<string, number>();
    BUCKET_ORDER.forEach((k, i) => rank.set(k, i));
    return [...counts.keys()].sort((a, b) => {
      const d = (counts.get(b) ?? 0) - (counts.get(a) ?? 0);
      return d !== 0 ? d : (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity);
    });
  }, [counts]);
  const toggleKind = (k: string) => {
    const next = new Set(active);
    if (!next.delete(k)) next.add(k);
    setSelected(next);
  };

  const scopeLabel = scope === 'user' ? t('fileTree.scopeGlobal') : t('fileTree.scopeProject');
  // 路径提示由名表派生（前端不写 harness 路径字面量）；词典只承载可译后缀。
  const dirList = HARNESS_ORDER.map((h) =>
    scope === 'user' ? `~/${harnessUiOf(h).dotDir}/` : `${harnessUiOf(h).dotDir}/`,
  ).join(' · ');

  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-semibold text-neutral-400 uppercase">
          {scopeLabel} {t('fileTree.title')}{' '}
          <span className="text-neutral-600 normal-case font-normal">
            {scope === 'user' ? dirList : t('fileTree.pathsProject', { dirs: dirList })}
          </span>
        </h2>
        <span className="ml-auto rounded-full bg-neutral-800/60 text-neutral-400 px-1.5 py-0.5 text-10 font-medium tabular-nums">
          {active.size ? `${visible.length} / ${assets.length}` : assets.length}
        </span>
        {allDirPaths.length > 0 && (
          <Tooltip
            label={anyCollapsed ? t('fileTree.expandAllDirs') : t('fileTree.collapseAllDirs')}
          >
            <button
              type="button"
              onClick={toggleAll}
              className="inline-flex items-center gap-1 rounded-full border border-neutral-600/50 bg-neutral-800 text-neutral-400 px-1.5 py-0.5 text-10 hover:bg-neutral-700 [&_svg]:pointer-events-none"
            >
              {anyCollapsed ? (
                <ChevronsUpDown className="h-2.5 w-2.5" />
              ) : (
                <ChevronsDownUp className="h-2.5 w-2.5" />
              )}
              {anyCollapsed ? t('fileTree.expandAll') : t('fileTree.collapseAll')}
            </button>
          </Tooltip>
        )}
      </div>

      {/* Multi-select type filter — empty selection shows every kind. */}
      <div className="flex flex-wrap items-center gap-1.5">
        <KindChip active={active.size === 0} onClick={() => setSelected(new Set())}>
          {t('fileTree.all')}
          <span className="tabular-nums text-10 opacity-70">{assets.length}</span>
        </KindChip>
        {chipKinds.map((k) => (
          <KindChip key={k} kind={k} active={active.has(k)} onClick={() => toggleKind(k)}>
            {k}
            <span className="tabular-nums text-10 opacity-70">{counts.get(k) ?? 0}</span>
          </KindChip>
        ))}
      </div>

      {tree.length === 0 ? (
        <p className="text-xs text-neutral-600 border border-dashed border-edge/[0.06] rounded-md p-3">
          {t('fileTree.emptyFiltered')}
        </p>
      ) : (
        // Fixed max height: the tree scrolls inside itself instead of
        // stretching the page (chips + panel below stay reachable).
        // max-h-[45%] 不用 45vh：根 zoom 下视口单位被二次放大（见 index.css #root 注）
        <div className="max-h-[45%] overflow-y-auto rounded-lg border border-edge/[0.06] bg-neutral-900/40 p-2 space-y-0.5">
          {tree.map((node) => (
            <AssetTreeNode
              key={node.type === 'dir' ? node.path : node.asset.relPath}
              node={node}
              depth={0}
              scope={scope}
              capabilities={capabilities}
              updateMap={updateMap}
              collapsed={collapsed}
              onToggle={toggle}
              onOpenFile={onOpenFile}
              onUninstall={onUninstall}
              home={home}
            />
          ))}
        </div>
      )}
    </section>
  );
}
