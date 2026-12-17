import { useEffect, useState, type ReactNode } from 'react';
import { Folder, Loader2 } from 'lucide-react';
import type { ProjectFileEntry } from '@/lib/api';
import { Resizer } from '@/components/Resizer';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { HeadBadge, iconFor } from './file-browser/entry-display';

/** 分界线强度：半透 edge 色随主题翻白/翻黑，深浅色下视觉强度一致。 */
const COL_DIVIDER = 'border-edge/[0.18]';

// ---- 恒 3 栏文件浏览骨架（macOS Finder column view 的几何层）----
// 左 = 父级列（根态空占位）| 中 = 当前操作列 | 右 = 预览列。
// 列内容与行交互全部由引用方自定义渲染（FileItem / filePreview 各页面自理），
// 本组件只管分栏几何、拖动分隔条与宽度记忆——框架层一份，多处复用。

/** 分栏宽度范围（比例 0–1，相对容器宽）与 localStorage 键前缀（跨会话持久：
 *  重开浏览器也在；存比例不存像素——窗口尺寸变了拖出来的布局照样成立）。 */
export const COLS_LEFT_MIN = 0.06;
export const COLS_LEFT_MAX = 0.3;
export const COLS_PREVIEW_MIN = 0.12;
export const COLS_PREVIEW_MAX = 0.55;
/** 中栏最小宽（px）：左右两栏拖到上限时中栏也不可压没（选中/双击主操作区）。 */
export const COLS_MIDDLE_MIN_PX = 260;

/** 比例 → px（按容器宽算；下限保底：极窄容器下比例算出的像素太小就回到可读宽度）。 */
const ratioToPx = (r: number, minPx: number, base: number): number =>
  Math.max(minPx, Math.round(r * base));

/** 两条分栏宽度的持久记忆（比例形态）：键前缀各页面自取（同页共享、跨页隔离）。
 *  `baseW` = 比例基准（调用方容器的实宽 px，缺省视口宽）——弹窗类容器的分栏
 *  比例须相对弹窗算，相对视口会在「弹窗宽 ≠ 视口宽」时整体错位。 */
export function useColumnWidths(key: string, baseW?: number): {
  leftW: number;
  setLeftW: (w: number) => void;
  previewW: number;
  setPreviewW: (w: number) => void;
} {
  const base = baseW ?? (typeof window === 'undefined' ? 1280 : window.innerWidth);
  const [leftR, setLeftRState] = useState<number>(() => {
    const v = Number(localStorage.getItem(`${key}:left`));
    return Number.isFinite(v) && v > 0 ? Math.min(COLS_LEFT_MAX, Math.max(COLS_LEFT_MIN, v)) : 0.14;
  });
  const [previewR, setPreviewRState] = useState<number>(() => {
    const v = Number(localStorage.getItem(`${key}:preview`));
    return Number.isFinite(v) && v > 0 ? Math.min(COLS_PREVIEW_MAX, Math.max(COLS_PREVIEW_MIN, v)) : 0.28;
  });
  useEffect(() => {
    localStorage.setItem(`${key}:left`, String(leftR));
    localStorage.setItem(`${key}:preview`, String(previewR));
  }, [key, leftR, previewR]);
  return {
    leftW: ratioToPx(leftR, 120, base),
    setLeftW: (px) => setLeftRState(Math.min(COLS_LEFT_MAX, Math.max(COLS_LEFT_MIN, px / base))),
    previewW: ratioToPx(previewR, 200, base),
    setPreviewW: (px) => setPreviewRState(Math.min(COLS_PREVIEW_MAX, Math.max(COLS_PREVIEW_MIN, px / base))),
  };
}

/** 父级列的默认条目清单：目录行点击 = 进入（onOpen），文件行只给上下文
 *  （点文件没有去处）。`onOpen` 缺省 = 整列只读预览（首屏聚焦项目的子目录
 *  视图——只许看，点了没去处）。`activePath` = 当前操作列正在展示的目录（高亮）。
 *  想换行渲染（勾选框、菜单…）就在引用方自己写一列，不经过这里。 */
export function FinderColumnList({
  entries,
  loading,
  activePath,
  onOpen,
}: {
  entries: ProjectFileEntry[];
  loading: boolean;
  activePath: string | null;
  onOpen?: (path: string) => void;
}) {
  const t = useT();
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      {loading && entries.length === 0 && (
        <li className="flex items-center gap-2 px-2.5 py-3 text-11 text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('common.loading')}
        </li>
      )}
      {!loading && entries.length === 0 && (
        <li className="px-2.5 py-3 text-11 text-neutral-600">{t('common.empty')}</li>
      )}
      {entries.map((entry) =>
        entry.kind === 'dir' ? (
          <li key={entry.path}>
            <button
              type="button"
              title={entry.path}
              onClick={() => onOpen?.(entry.path)}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1 text-left text-11',
                entry.path === activePath
                  ? 'bg-blue-500/15 text-neutral-100'
                  : 'text-neutral-400 hover:bg-edge/[0.04] hover:text-neutral-200',
              )}
            >
              {iconFor(entry)}
              <span className="min-w-0 flex-1 truncate font-mono">{entry.name}/</span>
              {entry.head && <HeadBadge head={entry.head} />}
            </button>
          </li>
        ) : (
          <li
            key={entry.path}
            title={entry.path}
            className="flex items-center gap-2 px-2.5 py-1 text-11 text-neutral-600"
          >
            {iconFor(entry)}
            <span className="min-w-0 flex-1 truncate font-mono">{entry.name}</span>
            {entry.head && <HeadBadge head={entry.head} />}
          </li>
        ),
      )}
    </ul>
  );
}

/** 父级列根态的空占位：一行根名（站根时没有父级，几何上仍要有这一列）。 */
export function RootPlaceholderCol({ label }: { label: string }) {
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      <li className="flex items-center gap-2 bg-blue-500/15 px-2.5 py-1 text-11 text-neutral-100">
        <Folder className="h-3.5 w-3.5 shrink-0 text-blue-300/80" />
        <span className="truncate">{label}</span>
      </li>
    </ul>
  );
}

/** 恒 3 栏骨架。`parentCol` 为 null 时摆根名占位（`parentRootLabel`）。
 *  `showPreview={false}` 收起右列（第一屏项目列表态：左占位 | 列表 | 右占位）。 */
export function FileColumnsBrowser({
  parentCol,
  parentRootLabel,
  middleCol,
  previewCol,
  leftW,
  onLeftResize,
  previewW,
  onPreviewResize,
  showPreview = true,
  dimSides = false,
}: {
  /** 父级列内容；null = 根态空占位（摆一行 `parentRootLabel`）。 */
  parentCol: ReactNode | null;
  parentRootLabel: string;
  /** 中列（当前操作列）：调用方完全自定义。 */
  middleCol: ReactNode;
  /** 右列（预览）内容。 */
  previewCol: ReactNode;
  leftW: number;
  onLeftResize: (delta: number) => void;
  /** 省略 = 右列 `w-2/5` 弹性宽（不参与拖动）；给值 = 固定宽 + 可拖动。 */
  previewW?: number;
  onPreviewResize?: (delta: number) => void;
  /** false = 右列摆空占位（无预览内容可摆的第一屏）。 */
  showPreview?: boolean;
  /** true = 三栏态左右栏压暗不可点（可操作栏只有中栏；与窄屏提示层同一语义）。 */
  dimSides?: boolean;
}) {
  const t = useT();
  const dim = 'pointer-events-none opacity-40';
  return (
    <>
      <div
        className={cn(
          'flex h-full min-w-0 shrink-0 flex-col border-r border-edge/[0.18]',
          dimSides && dim,
        )}
        style={{ width: leftW }}
      >
        {parentCol ?? <RootPlaceholderCol label={parentRootLabel} />}
      </div>
      <Resizer onResize={onLeftResize} title={t('app.resizeLeft')} />
      {/* min-w 保底：左右栏比例拖满/窗口收窄时中栏不可压没（主操作区）。 */}
      <div className="flex min-h-0 flex-1 flex-col" style={{ minWidth: COLS_MIDDLE_MIN_PX }}>{middleCol}</div>
      {previewW === undefined ? (
        <div
          className={cn(
            'flex w-2/5 shrink-0 flex-col border-l border-edge/[0.18]',
            dimSides && dim,
          )}
        >
          {previewCol}
        </div>
      ) : (
        <>
          <Resizer onResize={onPreviewResize ?? (() => {})} title={t('app.resizePreview')} />
          <div
            className={cn(
              'flex min-h-0 shrink-0 flex-col border-l border-edge/[0.18]',
              dimSides && dim,
            )}
            style={{ width: previewW }}
          >
            {showPreview ? previewCol : <RootPlaceholderCol label="" />}
          </div>
        </>
      )}
    </>
  );
}

// ---- 窄屏（<lg）三栏同屏窄排 ----

/** 窄屏的缩小版 Finder：三栏同屏，语义与桌面一致（左=父目录 / 中=当前目录 /
 *  右=预览），一眼看清层级。左右窄条只是提示层（内容压暗露出条目名，不可点
 *  不可滚）——可操作栏由 `active` 指定，缺省恒为中栏（只读浏览器：进目录 /
 *  返回 / 点父目录条目都只改中栏内容）。首屏两栏形态左栏不摆。
 *  景深：非活动栏半透明压暗，活动栏实色 + 阴影浮起。 */
export function MobileFadePanels({
  active = 'list',
  hasLeft,
  children,
}: {
  /** 可操作栏；缺省 'list'（中栏恒主展示区，左右窄条纯提示）。 */
  active?: 'list' | 'preview';
  /** false = 两栏形态（首屏无上一层级，左栏整个不摆）。 */
  hasLeft: boolean;
  /** [左栏, 中栏, 右栏]。 */
  children: [ReactNode, ReactNode, ReactNode];
}) {
  const [left, list, preview] = children;
  /** 远处的层：收成窄条，内容压暗仍可见（一眼认出是父目录还是预览）。
   *  内容整体左移越过行首图标——窄条里露出的是条目名称，不是一列图标。 */
  const back = 'w-12 min-w-0 overflow-hidden opacity-40';
  /** 眼前的层：占满剩余宽度，实色 + 投影浮起，唯一可操作栏。 */
  const front = 'flex-1 min-w-0 opacity-100 z-10 shadow-mac-lg';
  const paneCls = (isActive: boolean): string =>
    cn(
      'relative flex min-h-0 flex-col transition-all duration-300 ease-mac',
      COL_DIVIDER,
      isActive ? front : back,
      'border-r',
    );
  /** 非活动态的内容包一层：负边距把图标推出可视区，名字顶到窄条左缘。 */
  const backInner = '-ml-7 flex min-h-0 flex-1 flex-col';
  const midActive = active === 'list';
  const preActive = active === 'preview';
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {hasLeft && (
        <div className={cn(paneCls(false), 'pointer-events-none')}>
          <div className={backInner}>{left}</div>
        </div>
      )}
      <div className={paneCls(midActive)}>
        <div className={midActive ? 'flex min-h-0 flex-1 flex-col' : backInner}>{list}</div>
      </div>
      <div className={cn(paneCls(preActive), 'border-r-0')}>
        <div className={preActive ? 'flex min-h-0 flex-1 flex-col' : backInner}>{preview}</div>
      </div>
    </div>
  );
}

/** 窄屏面板切换事件（weave:mobile-pane）：保留给需要外部切屏的场景，
 *  组件内窄条不再上报——可操作栏由引用方 state 决定。 */
export function useMobilePaneSwitch(
  setScreen: (s: 'list' | 'left' | 'preview') => void,
): void {
  useEffect(() => {
    const onPane = (e: Event): void => {
      const d = (e as CustomEvent<string>).detail;
      setScreen(d === 'left' || d === 'preview' ? d : 'list');
    };
    window.addEventListener('weave:mobile-pane', onPane);
    return () => window.removeEventListener('weave:mobile-pane', onPane);
  }, [setScreen]);
}
