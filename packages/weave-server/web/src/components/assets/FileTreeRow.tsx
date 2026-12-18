import type { AssetAgent, AssetScope, FileAssetCategory, FileAssetUpdate, InstallCapabilities } from '@/lib/api';
import { canUninstall } from '@/lib/install-capabilities';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { cn, tildePath } from '@/lib/utils';
import { tagsOf, NAMESPACE_TAG, ROW_TAG_BASE, kindColor } from '@/lib/file-tags';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import {
  ChevronDown,
  ChevronRight,
  FileCode,
  FileSymlink,
  FileText,
  Folder,
  Trash2,
} from 'lucide-react';
import { fileStem, lastSegment, type TreeNode } from './file-tree-model';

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

export function KindChip({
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

export function AssetTreeNode({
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
              className="hover-reveal absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-neutral-500 opacity-0 group-hover/row:opacity-100 max-lg:opacity-100 hover:text-red-400 hover:bg-neutral-800 disabled:cursor-not-allowed [&_svg]:pointer-events-none"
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
