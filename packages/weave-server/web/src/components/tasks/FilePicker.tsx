import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { Check, ChevronDown, Folder } from 'lucide-react';
import { api, type ProjectFileEntry } from '@/lib/api';
import { useUiMode } from '@/lib/ui-mode';
import { useColumnWidths } from '@/components/FileColumnsBrowser';
import { FileBrowserDialog } from '@/components/file-browser/FileBrowserDialog';
import { FileListPane } from '@/components/file-browser/FileListPane';
import { useFilePreview } from '@/components/file-browser/useFilePreview';
import { useCodePreviewFind } from '@/components/file-browser/useCodePreviewFind';
import { useFinderColumns } from '@/components/file-browser/useFinderColumns';
import { dirOfPath, parentDirOf, parentFocusPath } from '@/components/file-browser/path-nav';
import { previewKindOf } from '@/components/file-browser/preview-kind';
import { useFileListing } from './file-picker/use-file-listing';
import { useFileSelection } from './file-picker/use-file-selection';
import { usePickerKeyboard } from './file-picker/use-picker-keyboard';
import { pickKey, type PickItem, type PickTarget, type PickerProject } from './file-picker/selection';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { useT } from '@/i18n/I18nProvider';
import { FilePickerHeader } from './file-picker/FilePickerHeader';
import { FilePickerColumns } from './file-picker/FilePickerColumns';
import { FilePickerList, type FilePickerListProps } from './file-picker/FilePickerList';
import { FilePickerPreview } from './file-picker/FilePickerPreview';
import { FilePickerPickedBar } from './file-picker/FilePickerPickedBar';
import { FilePickerFooter } from './file-picker/FilePickerFooter';

export type { PickItem, PickTarget, PickerProject } from './file-picker/selection';
export { togglePick, rangePick } from './file-picker/selection';

const isTextFileForPicker = (entry: ProjectFileEntry): boolean => previewKindOf(entry.name) === 'text';

/**
 * 项目文件引用选择器（superfile 式三栏）：父目录 | 当前目录 | 预览。
 *
 * 路径的**表达式由服务端给**（`entry.ref` / `sessionFileRef`，harness 自己的引用
 * 文法）——这里只把它当不透明字符串交给 `onPick`，绝不自拼 `@` 或 `#L`。
 * 索引也在服务端（打开即重建），本组件只负责取一页、防抖输入、把命中的字符区间上色。
 *
 * **第三栏答「这条选中是什么」**：目录列它的直接子项（只读，下钻仍归第二栏，
 * 两栏都能进会打架），文本给只读编辑器，图片给 `<img>`。
 *
 * 手势：单击只挪光标（第三栏跟着走），**Enter 恒为「确认选择」**（目录也当引用贴），
 * 下钻只归 `→` / 双击；空格或左侧勾选框 = 加入/移出「已选」，`Ctrl/Cmd+单击` 与 `Shift+单击`（连选）
 * 是桌面加速键。触屏没有 hover 也没有修饰键：单击仍是「进入」（老手感），
 * 多选只靠勾选框——**勾选框常显**，藏起来的钮在触屏上等于没有。已选非空时
 * 底条出「插入 N 项」，一次落定一批胶囊（顺序 = 点选顺序）。
 *
 * 预览是一个**只读**的 CodeMirror：行号可点（第一下起、第二下止）。查找与跳行
 * 用自己的一条小条而不是它自带的搜索面板——那面板带替换与编辑，而预览只该看；
 * 匹配高亮也是自绘的（search 扩展的高亮只在面板打开时才画）。
 *
 * 移动端返回键/侧滑先归弹窗自己的层（工具条 → 预览回列表 → 清搜索 → 回上一级
 * → 关弹窗），退完了才落回路由——压一枚带标记的历史记录消费 `popstate` 实现，
 * URL 恒不动。
 */

/** 三栏拖宽记忆的会话键（与全局文件浏览器分开，两处互不干扰）。 */
const SPLIT_KEY = 'weave:file-picker-split';

export function FilePicker({
  sessionId,
  projectId,
  rootLabel,
  linesSupported,
  dirSupported,
  initial,
  projects,
  activeProjectId,
  onPick,
  onClose,
}: {
  sessionId: string;
  /** 所属项目：文件数据面（索引/预览）是项目的，表达式才按会话现算。 */
  projectId: number;
  /** 跨项目选择器候选（超级代理宿主会话）：给了就走绝对路径引用（POST /path-ref），
   *  未给 = 普通会话保持原相对引用行为。 */
  projects?: PickerProject[];
  /** 默认浏览项目（缺省 = 会话主仓或宿主项目）。 */
  activeProjectId?: number;
  /** 项目名：面包屑与左栏的根那一格不写 `/`，写它。 */
  rootLabel: string;
  /** harness 认不认行区间（能力矩阵的 `pathRefLines`）。 */
  linesSupported: boolean;
  /** harness 认不认目录引用（能力矩阵的 `pathRefKinds`）：false 时目录行只给「进」不给「选」。 */
  dirSupported: boolean;
  /** 编辑一枚既有胶囊：从它的路径/行区间打开，选中后替换它。 */
  initial?: PickTarget;
  /** 落定一批引用：`ref` 原样交给调用方贴进输入框（一枚 = 一次单击，多枚 = 多选批量）。 */
  onPick: (items: PickItem[]) => void;
  onClose: () => void;
}) {
  const t = useT();
  const isDesktop = useUiMode().layout === 'desktop';
  /** 三栏拖宽（只桌面）：会话级记忆，重开弹窗还在。 */
  const { leftW, setLeftW, previewW, setPreviewW } = useColumnWidths(SPLIT_KEY);
  const crossProject = projects !== undefined;
  const rootId = 'main';
  const availableProjects = (projects ?? []).filter((p) => p.available);
  const fallbackProjectId =
    (initial?.projectId != null ? initial.projectId : undefined) ??
    activeProjectId ??
    availableProjects.find((p) => p.projectId === projectId)?.projectId ??
    availableProjects[0]?.projectId ??
    projectId;
  const [browsingProjectId, setBrowsingProjectId] = useState(fallbackProjectId);
  const activeProject =
    availableProjects.find((p) => p.projectId === browsingProjectId) ?? null;
  const browsingId = activeProject?.projectId ?? fallbackProjectId;
  const effectiveRootLabel = activeProject?.name ?? rootLabel;
  const [projectAnchor, setProjectAnchor] = useState<HTMLElement | null>(null);
  const [projectPaneOpen, setProjectPaneOpen] = useState(false);
  const userPickedProject = useRef(false);
  useEffect(() => {
    if (
      !initial &&
      !userPickedProject.current &&
      activeProjectId != null &&
      activeProjectId !== browsingProjectId &&
      availableProjects.some((p) => p.projectId === activeProjectId)
    ) {
      setBrowsingProjectId(activeProjectId);
    }
  }, [activeProjectId, availableProjects, browsingProjectId, initial]);

  const [query, setQuery] = useState('');
  const [dir, setDir] = useState(() => {
    if (!initial) return '';
    if (initial.kind === 'dir') return initial.path;
    return dirOfPath(initial.path);
  });
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  /** 窄屏：根态两栏（中=列表 / 右=预览窄条提示层），进目录后三栏（左=父目录列提示层）。
   *  可操作屏 = 列表 / 预览两态轮换（选中文件进预览屏操作），窄条本身不可点。 */
  const [screen, setScreen] = useState<'list' | 'preview'>(initial?.kind === 'file' ? 'preview' : 'list');

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  /** 编辑既有引用时要落回那一条：列表一回来就选中它，然后清账。 */
  const focusPath = useRef(initial?.kind === 'file' ? initial.path : null);
  /** 键盘导航中：方向键按下后悬停不再抢选中，直到鼠标真的动一下（键盘优先）。 */
  const kbdNav = useRef(false);
  /** 路过每一层的账（层级递进本身）：父级列的数据源，键 = `projectId:path`。 */
  const visited = useRef(new Map<string, { entries: ProjectFileEntry[]; total: number }>());
  /** 上一波 load 的 (project, dir, q)：同参重复 load 不重置选中（见 effect 内）。 */
  const lastLoadKeyRef = useRef<string | null>(null);

  const {
    q: listingQ,
    listing,
    entries,
    rootPath,
    total,
    capped,
    truncated,
    loading,
    error: listingError,
  } = useFileListing(browsingId, rootId, dir, query);

  /** Finder 父级列（桌面分栏 + 窄屏左栏，进入子目录后才有内容）。 */
  const finderCols = useFinderColumns(browsingId, dir, true, visited);

  const current = entries[selected];
  const { settled, preview, sub } = useFilePreview({
    projectId: browsingId,
    rootId,
    current,
    isTextFile: isTextFileForPicker,
  });
  const {
    picked,
    lines,
    setPickAnchor,
    toggleCurrentPick,
    togglePicked,
    rangePickTo,
    removePicked,
    clearPicked,
    onGutterClick,
  } = useFileSelection(current, initial, { projectId: browsingId, rootId });
  const findCtrl = useCodePreviewFind();

  const error = listingError ?? pickError;
  const searching = query.trim() !== '';

  // 层级递进的账留给父级列：你来时的每一层都在这儿（不为此单独发请求）。
  // 编辑既有引用时列表一回来就选中它；同参重复 load 不重置选中、不再自动跳预览屏。
  useEffect(() => {
    if (!listing) return;
    visited.current.set(`${browsingId}:${rootId}:${listing.dir}`, { entries: listing.entries, total: listing.total });
    const want = focusPath.current;
    const at = want ? listing.entries.findIndex((e) => e.path === want) : -1;
    focusPath.current = null;
    const key = `${browsingId}:${rootId}:${listing.dir}:${listingQ}`;
    const sameAsLast = lastLoadKeyRef.current === key;
    lastLoadKeyRef.current = key;
    if (!sameAsLast) {
      setSelected(at >= 0 ? at : 0);
      if (at >= 0 && listing.entries[at]!.kind === 'file') setScreen('preview');
    }
    setPickError(null);
  }, [listing, browsingId, listingQ]);

  // 换一条选中：查找条重来（行选区与勾选联动归 useFileSelection）。
  useEffect(() => {
    findCtrl.reset();
  }, [current?.path, initial, findCtrl.reset]);

  // 选中项滚进视野：回上一级时那一层可能远在折叠区外
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, entries]);

  /** 回到某一级时把「刚离开的那一层」选中——不然每次都从列表头上再找一遍。
   *  只认真正的祖先：`target` 为空即项目根。 */
  const goTo = (target: string): void => {
    focusPath.current = parentFocusPath(dir, target);
    setQuery('');
    setDir(target);
  };

  const goUp = (): void => {
    goTo(parentDirOf(dir));
  };

  /** 落定一条：表达式恒由服务端现算（文法归 harness，前端不拼；带行区间时多带
   *  lines，不带就是整条路径的形状）。跨项目走绝对路径引用。 */
  const makePick = async (
    entry: ProjectFileEntry,
    range: { start: number; end: number } | null,
  ): Promise<PickItem> => {
    if (crossProject) {
      const targetProjectId = 'projectId' in entry && typeof entry.projectId === 'number'
        ? entry.projectId
        : browsingId;
      const entryRootId = 'rootId' in entry && typeof entry.rootId === 'string' ? entry.rootId : rootId;
      const hit = await api.sessionPathRef(sessionId, {
        targetProjectId,
        relativePath: entry.path,
        kind: entry.kind,
        ...(range ? { lines: range } : {}),
        rootId: entryRootId,
      });
      return {
        ref: hit.ref,
        target: {
          path: hit.relativePath,
          kind: entry.kind,
          ...(range ? { lines: range } : {}),
          projectId: targetProjectId,
          rootId: entryRootId,
        },
      };
    }
    const { ref } = await api.sessionFileRef(sessionId, {
      path: entry.path,
      kind: entry.kind,
      ...(range ? { start: range.start, end: range.end } : {}),
    });
    return { ref, target: { path: entry.path, kind: entry.kind, ...(range ? { lines: range } : {}) } };
  };

  const pick = async (entry: ProjectFileEntry, withLines: boolean): Promise<void> => {
    const range = linesSupported && withLines && entry.kind === 'file' ? lines : null;
    setBusy(true);
    try {
      onPick([await makePick(entry, range)]);
    } catch (e) {
      setPickError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** 落定底条那一枚钮：有已选就整批插（顺序 = 点选顺序），否则就当前这条。
   *  每条的表达式都由服务端现算（文法归服务端），并行打。 */
  const commit = async (): Promise<void> => {
    if (picked.length === 0) {
      if (current) await pick(current, true);
      return;
    }
    setBusy(true);
    try {
      const currentKey = current ? pickKey({ ...current, projectId: browsingId, rootId }) : '';
      const items: PickItem[] = await Promise.all(
        picked.map(async (e) => {
          const range =
            linesSupported && e.kind === 'file' && pickKey(e) === currentKey ? lines : null;
          return makePick(e, range);
        }),
      );
      onPick(items);
    } catch (err) {
      setPickError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /** 进一条：目录就下钻，文件则（桌面直接落定 / 窄屏先进预览）。 */
  const enter = (entry: ProjectFileEntry): void => {
    if (entry.kind === 'dir') {
      setQuery('');
      // 返回时聚焦到进来的那个目录（goTo 侧同款账）
      focusPath.current = entry.path;
      setDir(entry.path);
      setScreen('list');
      return;
    }
    if (!isDesktop) {
      setScreen('preview');
      return;
    }
    if (picked.length > 0) {
      void commit();
      return;
    }
    void pick(entry, true);
  };

  /** Enter = 确认选择：有已选就整批落定，否则落定当前这条（目录也按目录引用贴）。
   *  与「进入目录」分开——下钻归 `→` / 双击，回车只管「就它了」。 */
  const confirm = (entry: ProjectFileEntry): void => {
    if (picked.length > 0) {
      void commit();
      return;
    }
    if (entry.kind === 'file' || dirSupported) {
      void pick(entry, true);
      return;
    }
    // harness 不认目录引用：这一条没有可贴的东西，回车只能带路
    enter(entry);
  };

  const switchProject = (nextId: number): void => {
    setProjectAnchor(null);
    setProjectPaneOpen(false);
    if (nextId === browsingId) return;
    userPickedProject.current = true;
    setBrowsingProjectId(nextId);
    setDir('');
    setQuery('');
    setSelected(0);
    setScreen('list');
    focusPath.current = null;
    lastLoadKeyRef.current = null;
    setPickError(null);
  };

  const projectList = (
    <ul role="listbox" className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      {availableProjects.map((p) => {
        const active = p.projectId === browsingId;
        return (
          <li key={p.projectId}>
            <button
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => switchProject(p.projectId)}
              className={
                active
                  ? 'flex w-full items-center gap-2 bg-blue-500/15 px-3 py-1.5 text-left text-xs text-neutral-100'
                  : 'flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.04]'
              }
            >
              <Folder className="h-3.5 w-3.5 shrink-0 text-blue-300/80" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{p.name}</span>
                {p.rootLabel && (
                  <span className="block truncate font-mono text-10 text-neutral-500">
                    {p.rootLabel}
                  </span>
                )}
              </span>
              {active && <Check className="h-3.5 w-3.5 shrink-0 text-blue-300" />}
            </button>
          </li>
        );
      })}
    </ul>
  );

  const projectSwitcher = crossProject && availableProjects.length > 0 ? (
    <button
      type="button"
      title={activeProject?.rootLabel}
      onClick={(e) => {
        if (isDesktop) setProjectAnchor((prev) => (prev ? null : e.currentTarget));
        else setProjectPaneOpen(true);
      }}
      className="flex min-w-0 max-w-48 shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-1.5 py-1 text-11 text-neutral-300 hover:bg-edge/[0.05] hover:text-neutral-100"
    >
      <Folder className="h-3 w-3 shrink-0 text-blue-300/80" />
      <span className="min-w-0 truncate">{effectiveRootLabel}</span>
      {availableProjects.length > 1 && <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />}
    </button>
  ) : null;

  usePickerKeyboard({
    isDesktop,
    screen,
    setScreen,
    query,
    setQuery,
    dir,
    goUp,
    onClose,
    searchRef,
    kbdNav,
    current,
    entries,
    selected,
    setSelected,
    confirm,
    enter,
    toggleCurrentPick,
    bar: findCtrl.bar,
    setBar: findCtrl.setBar,
    projectPaneOpen,
    onCloseProjectPane: () => setProjectPaneOpen(false),
  });

  const listProps: FilePickerListProps = {
    entries,
    loading,
    error,
    selected,
    picked,
    projectId: browsingId,
    rootId,
    searching,
    dir,
    dirSupported,
    listRef,
    // 鼠标真的动了才把选中权交回悬停（键盘优先：停着不动的指针不许抢）
    onMouseMove: () => {
      kbdNav.current = false;
    },
    onRowHover: (i) => {
      if (isDesktop && !kbdNav.current) setSelected(i);
    },
    onRowClick: (e: MouseEvent<HTMLButtonElement>, entry, i) => {
      const pickable = entry.kind === 'file' || dirSupported;
      // 修饰键 = 直接多选；触屏没有 hover 也没有修饰键，单击仍走「进入」
      if (pickable && (e.ctrlKey || e.metaKey)) {
        setSelected(i);
        togglePicked(entry);
        return;
      }
      if (pickable && e.shiftKey) {
        rangePickTo(entries, selected, i);
        setSelected(i);
        return;
      }
      setSelected(i);
      setPickAnchor(i);
      if (!isDesktop) enter(entry);
    },
    onRowDoubleClick: (entry) => {
      if (isDesktop) enter(entry);
    },
    onTogglePick: toggleCurrentPick,
  };

  const list = <FilePickerList {...listProps} />;
  const listPane = (
    <FileListPane loading={loading}>
      <FilePickerList {...listProps} />
    </FileListPane>
  );
  const previewPane = (
    <FilePickerPreview
      isDesktop={isDesktop}
      projectId={browsingId}
      settled={settled}
      preview={preview}
      sub={sub}
      current={current}
      searching={searching}
      linesSupported={linesSupported}
      dirSupported={dirSupported}
      lines={lines}
      busy={busy}
      findCtrl={findCtrl}
      onBack={() => setScreen('list')}
      onGutterClick={onGutterClick}
      onPickCurrent={() => {
        if (current) void pick(current, true);
      }}
    />
  );

  return (
    <FileBrowserDialog
      onClose={onClose}
      header={
        <FilePickerHeader
          isDesktop={isDesktop}
          screen={screen}
          dir={dir}
          rootPath={rootPath}
          rootLabel={projectPaneOpen ? t('tasks.fileSelectProject') : effectiveRootLabel}
          query={query}
          onQueryChange={setQuery}
          onGoUp={goUp}
          onClose={onClose}
          searchRef={searchRef}
          projectSwitcher={projectPaneOpen ? undefined : projectSwitcher}
          hideSearch={projectPaneOpen}
          onBack={projectPaneOpen ? () => setProjectPaneOpen(false) : undefined}
          backDisabled={projectPaneOpen ? false : undefined}
        />
      }
    >
      {projectAnchor && isDesktop && (
        <AnchorPopover anchor={projectAnchor} onClose={() => setProjectAnchor(null)} className="w-80 p-1">
          {projectList}
        </AnchorPopover>
      )}
      {/* 体：恒 3 栏（父级列 | 当前操作列 | 预览）。窄屏渐入渐出双面板。
          键盘处理只挂在列表这一侧——预览里是编辑器，方向键归它。 */}
      <div className="flex min-h-0 flex-1 flex-col">
        {!isDesktop && projectPaneOpen ? (
          projectList
        ) : (
        <FilePickerColumns
          isDesktop={isDesktop}
          screen={screen}
          dir={dir}
          rootLabel={effectiveRootLabel}
          finderCols={finderCols}
          leftW={leftW}
          setLeftW={setLeftW}
          previewW={previewW}
          setPreviewW={setPreviewW}
          onOpenParent={(p) => {
            setQuery('');
            setDir(p);
          }}
          list={list}
          listPane={listPane}
          previewPane={previewPane}
        />
        )}
        {/* 已选条：有勾选就整批落定（顺序 = 点选顺序）。窄屏也摆——触屏只能靠它。
            逐枚胶囊列出（2026-11-18 用户裁决，与会话穿梭选择器同款），悬停浮现
            移除 X 可单独撤销；路径长，胶囊内 max-w 截断 + title 揭示全文。 */}
        {picked.length > 0 && (
          <FilePickerPickedBar
            picked={picked}
            projectLabelOf={(id) => availableProjects.find((p) => p.projectId === id)?.name}
            onRemove={removePicked}
            onClear={clearPicked}
            onCommit={() => void commit()}
          />
        )}
        {/* 底条：条数 / 截断提示 */}
        <FilePickerFooter query={query} capped={capped} total={total} truncated={truncated} />
      </div>
    </FileBrowserDialog>
  );
}
