import { useEffect, useRef, useState } from 'react';
import type { ProjectFileEntry, ProjectRow } from '@/lib/api';
import { pushFileHistory, type FileHistoryEntry } from '@/lib/file-history';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useBackPop } from '@/lib/back-pop';
import { useUiMode } from '@/lib/ui-mode';
import {
  FileColumnsBrowser,
  FinderColumnList,
  MobileFadePanels,
  useColumnWidths,
} from '@/components/FileColumnsBrowser';
import { Resizer } from '@/components/Resizer';
import { useDocumentKeydown } from '@/components/picker/use-document-keydown';
import { HOVER_LOAD_MS, SPLIT_KEY } from './file-browser/helpers';
import { dirOfPath, parentDirOf, parentFocusPath } from './file-browser/path-nav';
import { joinAbsPath } from './file-browser/entry-display';
import { useFinderColumns } from './file-browser/useFinderColumns';
import { useFileHistory } from './file-browser/useFileHistory';
import { useProjectFileListing } from './file-browser/useProjectFileListing';
import { useGlobalFileSearch } from './file-browser/useGlobalFileSearch';
import { useFilePreview } from './file-browser/useFilePreview';
import { usePreviewFind } from './file-browser/usePreviewFind';
import { useRowMenu } from './file-browser/useRowMenu';
import { useFileBrowserKeyboard } from './file-browser/useFileBrowserKeyboard';
import { FileBrowserHeader } from './file-browser/FileBrowserHeader';
import { FileList, ProjectList } from './file-browser/FileBrowserListPane';
import { FileListPane } from './file-browser/FileListPane';
import { FileBrowserPreviewPane, FileMetaPane } from './file-browser/FileBrowserPreviewPane';
import { FileRowMenu } from './file-browser/FileRowMenu';
import { FileBrowserDialog } from './file-browser/FileBrowserDialog';

/**
 * 项目文件资源浏览器（只读 modal）：FilePicker 的项目级全量版——同样的三栏
 * （父目录 | 当前目录 | 预览）、同样的列表行与只读 CodeMirror，但没有「引用」
 * 这一层：不贴胶囊、不勾选、不落定，纯粹浏览 + 搜索 + 预览。入口 = 项目卡
 * 快捷按钮与全局搜索（Ctrl+K）的文件结果。
 *
 * **只读边界**（用户裁决）：查找（匹配高亮 + 上/下一个）与跳行保留；替换、
 * 保存、写端点一律不做——CodePreview 恒 `editable.of(false)`。
 *
 * 全屏照 SessionMessages 先例：面板类切 `absolute inset-0`（z-[55]，在右栏之上、
 * 菜单/弹窗之下），ESC 链里全屏优先于关闭。本组件恒为 portal，全屏只换面板类、
 * 不切挂载点。
 */
export function FileBrowserModal({
  projectId,
  projectName,
  path,
  projects,
  onClose,
}: {
  projectId: number;
  /** 项目名：面包屑根与左栏的根那一格写它，不写 `/`。 */
  projectName: string;
  /** 初始定位：文件 → 落在其目录并直接预览；目录 → 落在该目录。 */
  path?: string;
  /** 全项目模式（Ctrl+B）：给全部活跃项目——中栏第一屏列项目，点项目就地进入
   *  该项目（同一弹窗切换 projectId），面包屑退回根时回到项目列表。 */
  projects?: ProjectRow[];
  onClose: () => void;
}) {
  const t = useT();
  const isDesktop = useUiMode().layout === 'desktop';
  /** 键鼠交互模式：hover 选中与长按分流（触屏才有长按）。 */
  const finePointer = useUiMode().input === 'pointer';

  const [query, setQuery] = useState('');
  const [dir, setDir] = useState(() => (path ? dirOfPath(path) : ''));
  const [selected, setSelected] = useState(0);
  /** 窄屏可操作栏恒为中栏（MobileFadePanels 的窄条只是提示层不可点），
   *  screen 已随该裁决退役——导航动作只改中栏内容。
   *  窄屏「到底」态：点了文件，中栏整个切进文件预览（路径/渲染⇄原始/查找/
   *  跳行/正文满宽可用）；进目录或返回列表即清。桌面不用（右栏本就满宽）。 */
  const [viewing, setViewing] = useState<ProjectFileEntry | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 全屏（SessionMessages 先例）：面板类切换，ESC 链里优先于关闭。 */
  const [fullscreen, setFullscreen] = useState(false);
  /** 三栏拖宽（只桌面）：useColumnWidths 的比例持久记忆（localStorage）。 */
  const { leftW, setLeftW, previewW, setPreviewW } = useColumnWidths(SPLIT_KEY);
  /** 首屏两栏分界：记比例（0.1–0.9，随窗口缩放跟着走）到 localStorage（跨会话
   *  持久），null = 未拖过 = 居中。 */
  const [homeSplit, setHomeSplit] = useState<number | null>(() => {
    const v = Number(localStorage.getItem(`${SPLIT_KEY}:home`));
    return Number.isFinite(v) && v >= 0.1 && v <= 0.9 ? v : null;
  });
  useEffect(() => {
    if (homeSplit != null) localStorage.setItem(`${SPLIT_KEY}:home`, String(homeSplit));
  }, [homeSplit]);
  const homeBodyRef = useRef<HTMLDivElement>(null);
  /** 拖动：增量换算成比例落库（容器宽实时读，比例不写死像素）。 */
  const homeSplitDrag = (d: number): void => {
    const w = homeBodyRef.current?.clientWidth;
    if (!w) return;
    setHomeSplit((r) => Math.min(0.9, Math.max(0.1, (r ?? 0.5) + d / w)));
  };

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const projScrollRef = useRef<HTMLUListElement | null>(null);
  /** 初始定位要落的那一条：列表一回来就选中它，然后清账。 */
  const focusPath = useRef<string | null>(path ?? null);
  /** 键盘导航中：方向键按下后悬停不再抢选中，直到鼠标真的动一下（键盘优先）。 */
  const kbdNav = useRef(false);
  /** 用户是否亲手选过行（hover/点击/方向键）：置位后列表回来自动不再跳回第一行。 */
  const userTouched = useRef(false);
  /** 路过每一层的账（层级递进本身）：父级列的数据源，键 = `projectId:path`。
   *  切项目清账——上一个项目的层对下一个项目没有意义。 */
  const visited = useRef(new Map<string, { entries: ProjectFileEntry[]; total: number }>());
  /** 全项目第一屏的选中项目（↑↓/Enter 与 hover 共用；进入文件树后闲置）。 */
  const [projSelected, setProjSelected] = useState(0);
  /** 全项目模式：null = 还没进任何项目（首屏，主区列项目）；非 null = 已进入。
   *  面包屑点根（goTo('')）只停在该项目根，出项目走返回链的 exitOneLevel。 */
  const [picked, setPicked] = useState<ProjectRow | null>(null);
  /** 首屏聚焦的项目（未进项目时）：聚焦即在中栏渲染它的根目录列表、右栏预览
   *  跟随选中行——与进项目后「聚焦渲染、点击进入」同构。 */
  const [focused, setFocused] = useState<ProjectRow | null>(null);
  /** 首屏项目驻留表（hover 与键盘 ↑↓ 共用）：高亮（projSelected）实时跟手，
   *  focused（驱动标题 + 加载）驻留到点才变——扫过项目列表时右栏整体不动。 */
  const focusTimer = useRef<number | null>(null);
  const clearFocusTimer = (): void => {
    if (focusTimer.current != null) {
      window.clearTimeout(focusTimer.current);
      focusTimer.current = null;
    }
  };
  const dwellFocus = (p: ProjectRow): void => {
    clearFocusTimer();
    focusTimer.current = window.setTimeout(() => {
      focusTimer.current = null;
      setFocused(p);
    }, HOVER_LOAD_MS);
  };
  useEffect(() => () => clearFocusTimer(), []);

  /** 数据面生效的 projectId/projectName：进项目跟 picked，首屏跟 focused。 */
  const activeProjectId = picked?.id ?? focused?.id ?? projectId;
  const activeProjectName = picked?.name ?? focused?.name ?? projectName;
  /** 全项目模式的首屏（还没进项目）：最近打开显示**跨项目合并**——此时没有
   *  「当前项目」，按某个项目的桶显示会让内容取决于鼠标停在哪个项目行上。 */
  const allProjectsMode = (projects?.length ?? 0) > 0 && !picked;
  const projectRows: ProjectRow[] = projects ?? [];
  const projectListShown = picked === null && !!projects;

  const { history, setHistory, alive: historyAlive } = useFileHistory({
    activeProjectId,
    historyOpen,
    allProjectsMode,
    projects,
  });

  const {
    entries,
    total,
    capped,
    truncated,
    root,
    loading,
    error,
    refreshing,
    refreshIndex,
    reload,
    resetLastLoadKey,
  } = useProjectFileListing({
    activeProjectId,
    dir,
    query,
    enabled: !(projects && !picked && !focused),
    setSelected,
    focusPathRef: focusPath,
    userTouchedRef: userTouched,
    visitedRef: visited,
  });

  // 父级列数据（桌面左栏与窄屏左栏共用）：未进项目（dir=''）时为空——左栏摆项目列表
  const finderCols = useFinderColumns(
    activeProjectId,
    picked ? dir : '',
    picked !== null,
    visited,
  );

  const { fileHits, hitsTruncated } = useGlobalFileSearch({
    query,
    projectListShown,
    setProjSelected,
  });

  const current = entries[selected];
  const { settled, preview, sub } = useFilePreview({ projectId: activeProjectId, current });
  const findCtl = usePreviewFind(current);
  const rowMenuApi = useRowMenu({ activeProjectId, finePointer });

  // 选中项滚进视野：回上一级时那一层可能远在折叠区外（项目列表同理，见 projectListShown）
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected, entries]);
  useEffect(() => {
    projScrollRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [projSelected]);

  /** 全项目模式退回项目列表第一屏（ESC 链与移动端返回共用）：退到根先是这层，
   *  再退才轮到 onClose。返回 false/true 表达「层退完了没」。 */
  const exitOneLevel = (): boolean => {
    if (projects && picked) {
      setPicked(null);
      userTouched.current = false;
      return true;
    }
    return false;
  };

  /** ESC 逐层退：查找条 → 全屏 → 关 modal（焦点可能在预览里，挂 document 捕获阶段）。 */
  useDocumentKeydown((e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (findCtl.bar) findCtl.setBar(null);
    else if (fullscreen) setFullscreen(false);
    else if (exitOneLevel()) return;
    else onClose();
  });

  /** 回到某一级时把「刚离开的那一层」选中——不然每次都从列表头上再找一遍。
   *  只认真正的祖先：`target` 为空即项目根。 */
  const goTo = (target: string): void => {
    focusPath.current = parentFocusPath(dir, target);
    // 全项目模式退回根 = 停在该项目的文件树根（picked 不动：返回上一级的终点
    // 是项目根，再退一次才轮到 exitOneLevel 出项目回项目列表第一屏）
    userTouched.current = false;
    setQuery('');
    setViewing(null);
    setDir(target);
  };

  const goUp = (): void => {
    if (dir === '') {
      // 全项目模式站在文件树根：上一级 = 项目列表第一屏
      exitOneLevel();
      return;
    }
    goTo(parentDirOf(dir));
  };

  /** 进一条：目录就下钻，文件就选中（预览跟着选中走）；
   *  窄屏点文件 = 到底，中栏切进文件预览。 */
  const enter = (entry: ProjectFileEntry): void => {
    if (entry.kind === 'dir') {
      setQuery('');
      // 返回时聚焦到进来的那个目录：重置「用户选过行」（否则返回后列表回来自动
      // 不覆盖选中），focusPath 指着它让 load 定位
      userTouched.current = false;
      focusPath.current = entry.path;
      setDir(entry.path);
      setViewing(null);
      return;
    }
    // 文件 = 到底态：中栏整个切进预览、右栏摆元信息（窄屏与桌面同构）
    if (entry.kind === 'file') {
      setViewing(entry);
      if (activeProjectId) setHistory(pushFileHistory(activeProjectId, entry));
    }
  };

  /** 全项目模式点一条项目：就地切进该项目（从根开始浏览）。
   *  `targetPath` = 搜索命中落点：直接定位到该文件/目录。 */
  const pickProject = (p: ProjectRow, targetPath?: string): void => {
    setPicked(p);
    userTouched.current = false;
    visited.current.clear();
    setQuery('');
    setViewing(null);
    // 聚焦项目再点击进入：projectId/dir/query 全都没变，effect 依赖不动 +
    // lastLoadKeyRef 同参 → 不闸这里 load 永不发起，中栏空白（entries 已清）。
    resetLastLoadKey();
    if (targetPath) {
      setDir(dirOfPath(targetPath));
      focusPath.current = targetPath;
    } else {
      setDir('');
    }
    setSelected(0);
    reload(true);
  };

  /** 首屏聚焦项目 ↔ 数据面同步：focused 变化即把中栏切到该项目根目录列表
   *  （聚焦渲染，不进入——三栏态的进入是 pickProject）。dir 归零：上一个
   *  项目浏览到多深都不带走。 */
  useEffect(() => {
    if (picked || !focused) return;
    userTouched.current = false;
    focusPath.current = null;
    setQuery('');
    setViewing(null);
    setDir('');
    resetLastLoadKey();
    reload(true);
  }, [focused, picked, reload, resetLastLoadKey]);

  useFileBrowserKeyboard({
    searchRef,
    projectListShown,
    fileHits,
    projects,
    projectRows,
    projSelected,
    setProjSelected,
    focused,
    dwellFocus,
    entries,
    selected,
    setSelected,
    viewing,
    setViewing,
    kbdNav,
    userTouched,
    setQuery,
    pickProject,
    enter,
    goUp,
  });

  // 首屏默认聚焦：打开时所在的项目（projectId 命中 projects 里那行）优先——
  // 从哪个项目页面进就聚焦谁；全局视图无命中回落第一个。projects 一到就补账，
  // 中栏从第一拍起就有内容可看。高亮（projSelected）与聚焦同行——聚焦谁就亮谁。
  useEffect(() => {
    if (!picked && !focused && projectRows.length > 0) {
      const idx = Math.max(0, projectRows.findIndex((p) => p.id === projectId));
      setProjSelected(idx);
      setFocused(projectRows[idx]!);
    }
  }, [picked, focused, projectRows, projectId]);

  /** 移动端返回键/侧滑：先归弹窗自己的层（工具条 → 预览回列表 → 清搜索 →
   *  回上一级），退无可退才关弹窗——「返回上一级优先」由 onBack 返回 false
   *  表达（层没退完，钩子补一枚历史记录让下一次返回继续归它）。 */
  useBackPop(true, () => {
    if (findCtl.bar) {
      findCtl.setBar(null);
      return true;
    }
    if (fullscreen) {
      setFullscreen(false);
      return true;
    }
    // 窄屏「到底」态：先退回目录列表，再逐层往下退
    if (!isDesktop && viewing) {
      setViewing(null);
      return true;
    }
    if (query !== '') {
      setQuery('');
      return true;
    }
    if (dir !== '') {
      goUp();
      return false;
    }
    if (exitOneLevel()) return true;
    onClose();
    return true;
  });

  const crumb = dir ? dir.split('/') : [];
  /** 搜索是当前目录子树的（带 q 时 `dir` 照传）：行与预览头都按这个口径换展示。 */
  const searching = query.trim() !== '';
  /** 头部完整路径：进项目 = 项目根 + 当前目录；首屏 = 键盘/hover 高亮那个项目的
   *  绝对路径（列表高亮即头部所指，搜索范围说明跟着它走）。 */
  const headerPath = picked
    ? root
      ? joinAbsPath(root, dir, false)
      : activeProjectName
    : (focused?.path ?? activeProjectName);

  const handleHeaderBack = (): void => {
    // 窄屏「到底」态：先退回目录列表（多退一级的修复——返回键也要
    // 走 backPop 同一条链：到底 → 列表 → 上一级）
    if (!isDesktop && viewing) {
      setViewing(null);
      return;
    }
    goUp();
  };

  const handleHistoryOpen = (e: FileHistoryEntry): void => {
    setHistoryOpen(false);
    const key = e.projectId != null ? `${e.projectId}:${e.path}` : e.path;
    if (historyAlive && !historyAlive.has(key)) return;
    // 合并视图的条目带项目：先切进该项目并定位到这条路径（顺带刷新
    // 它在桶里的时刻——与单项目分支 enter() 的记账口径一致）
    if (e.projectId != null) {
      const p = projects?.find((x) => x.id === e.projectId);
      if (p) {
        pushFileHistory(e.projectId, { path: e.path, name: e.name });
        pickProject(p, e.path);
      }
      return;
    }
    enter({ path: e.path, name: e.name, kind: 'file' });
  };

  const projectList = projectRows.length > 0 ? (
    <ProjectList
      projectRows={projectRows}
      fileHits={fileHits}
      hitsTruncated={hitsTruncated}
      projSelected={projSelected}
      finePointer={finePointer}
      kbdNav={kbdNav}
      suppressRowClick={rowMenuApi.suppressRowClick}
      projScrollRef={projScrollRef}
      onMouseLeave={clearFocusTimer}
      onHoverHit={(i) => {
        // 粗指针（触屏）的 tap 会顺带 fire mouseover：返回首屏那一下
        // 指针停在哪儿就把聚焦抢到哪行（实测总落在第一行）。hover
        // 选中只给精指针。
        if (!finePointer || kbdNav.current) return;
        setProjSelected(i);
      }}
      onSelectHit={(i, proj, hit) => {
        userTouched.current = true;
        setProjSelected(i);
        pickProject(proj, hit.path);
      }}
      onHoverProject={(i, p) => {
        // 悬停 = 只聚焦（中栏渲染该项目根列表、右栏预览跟随），不进入；
        // 进入（切三栏文件树态）只有点击。窄屏不悬停——tap 扫过行会抢屏。
        // 高亮实时；focused（标题 + 加载）驻留落定，扫过时右栏整体不动。
        if (!isDesktop || kbdNav.current) return;
        setProjSelected(i);
        if (p !== focused) dwellFocus(p);
      }}
      onSelectProject={(i, p) => {
        userTouched.current = true;
        clearFocusTimer();
        setProjSelected(i);
        setFocused(p);
        pickProject(p);
      }}
      onProjPointerDown={rowMenuApi.onProjPointerDown}
      onProjPointerMove={rowMenuApi.onRowPointerMove}
      clearRowPress={rowMenuApi.clearRowPress}
      onOpenMenu={rowMenuApi.openRowMenu}
    />
  ) : null;

  const listPane = (
    <FileListPane loading={loading}>
      <FileList
        entries={entries}
        selected={selected}
        searching={searching}
        dir={dir}
        loading={loading}
        error={error}
        isDesktop={isDesktop}
        finePointer={finePointer}
        kbdNav={kbdNav}
        suppressRowClick={rowMenuApi.suppressRowClick}
        listRef={listRef}
        activeProjectId={activeProjectId}
        root={root}
        onHover={(i) => {
          // 键盘刚走过的行不许被「指针刚好停在那儿」抢回去
          if (isDesktop && !kbdNav.current) {
            userTouched.current = true;
            setSelected(i);
          }
        }}
        onSelect={(i, entry) => {
          userTouched.current = true;
          setSelected(i);
          // 单击 = 选中聚焦；文件行单击即到底态（中栏切预览、右栏元信息，
          // 窄屏与桌面同构）；目录行单击只聚焦（预览栏渲染子目录），双击/→ 才进入
          if (entry.kind === 'file' || !isDesktop) enter(entry);
        }}
        onEnter={enter}
        onRowPointerDown={rowMenuApi.onRowPointerDown}
        onRowPointerMove={rowMenuApi.onRowPointerMove}
        clearRowPress={rowMenuApi.clearRowPress}
        onOpenMenu={rowMenuApi.openRowMenu}
      />
    </FileListPane>
  );

  const openRelative = (targetPath: string): void => {
    const targetDir = dirOfPath(targetPath);
    setQuery('');
    if (targetDir === dir) {
      const at = entries.findIndex((e) => e.path === targetPath);
      if (at >= 0) {
        const target = entries[at]!;
        userTouched.current = true;
        setSelected(at);
        if (target.kind === 'file') enter(target);
        return;
      }
    }
    userTouched.current = false;
    focusPath.current = targetPath;
    setViewing(null);
    if (targetDir === dir) {
      resetLastLoadKey();
      reload(true);
    } else {
      setDir(targetDir);
    }
  };

  const previewPane = (
    <FileBrowserPreviewPane
      activeProjectId={activeProjectId}
      picked={picked}
      focused={focused}
      root={root}
      entries={entries}
      loading={loading}
      settled={settled}
      preview={preview}
      sub={sub}
      find={findCtl}
      onOpenRelative={openRelative}
    />
  );

  /** 窄屏「到底」态的右窄条：文件元信息——正文已满宽在中栏。 */
  const mobileMetaPane = <FileMetaPane entry={viewing} />;

  return (
    <FileBrowserDialog
      onClose={onClose}
      fullscreen={fullscreen}
      header={
        <FileBrowserHeader
          picked={picked}
          crumb={crumb}
          headerPath={headerPath}
          isDesktop={isDesktop}
          onBack={handleHeaderBack}
          history={history}
          historyAlive={historyAlive}
          historyOpen={historyOpen}
          onToggleHistory={() => setHistoryOpen((v) => !v)}
          onHistoryOpen={handleHistoryOpen}
          onHistoryClose={() => setHistoryOpen(false)}
          query={query}
          onQueryChange={setQuery}
          searchRef={searchRef}
          showRefresh={!projectList}
          refreshing={refreshing}
          onRefresh={refreshIndex}
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((f) => !f)}
          onClose={onClose}
        />
      }
    >
      {/* 体：父目录 | 当前目录 | 预览。桌面进项目后三栏（父目录 | 当前 | 预览），
          首屏两栏（项目列表 = 主展示区 + 右栏聚焦项目元信息）；窄屏一屏一栏，
          左右窄条提示层渐入渐出——两套布局同一套状态机（聚焦渲染、点击进入）。 */}
      <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            {isDesktop && picked ? (
              // 桌面进项目后恒 3 栏。左栏语义与窄屏同一份：项目根（无父列）=
              // 项目列表（可点切换项目），深处 = 父目录列——不摆「浏览文件」占位。
              <FileColumnsBrowser
                parentCol={
                  finderCols.length > 0 ? (
                    <FinderColumnList
                      entries={finderCols[0]!.entries}
                      loading={finderCols[0]!.loading}
                      activePath={dir}
                      onOpen={(p) => {
                        setQuery('');
                        setDir(p);
                      }}
                    />
                  ) : (
                    projectList
                  )
                }
                parentRootLabel={t('app.openFileBrowser')}
                middleCol={viewing ? previewPane : listPane}
                previewCol={viewing ? mobileMetaPane : previewPane}
                leftW={leftW}
                onLeftResize={(d) => setLeftW(leftW + d)}
                previewW={current ? previewW : undefined}
                onPreviewResize={(d) => setPreviewW(previewW - d)}
                dimSides
              />
            ) : isDesktop ? (
              /* 桌面首屏两栏：项目列表 = 主展示区 + 右栏 = 聚焦项目根子目录
                 （只读预览，聚焦渲染不进入）。分界可拖，默认居中。 */
              <div ref={homeBodyRef} className="flex min-h-0 min-w-0 flex-1">
                <div
                  className="flex min-h-0 min-w-0 flex-col"
                  style={{ width: `${(homeSplit ?? 0.5) * 100}%` }}
                >
                  {projectList}
                </div>
                <Resizer onResize={homeSplitDrag} title={t('app.resizeLeft')} />
                <div className="pointer-events-none flex min-h-0 min-w-0 flex-1 flex-col border-l border-edge/[0.18] opacity-40">
                  {previewPane}
                </div>
              </div>
            ) : (
              /* 窄屏（状态机）：level = picked 有无。可操作栏恒为中栏。
                 root 首屏 = 两栏，主展示区就是项目列表（中栏位）；
                 inside = 三栏：左=上一层级（项目根时=项目列表，深处=父目录列）/
                 中=当前目录（导航只改内容）/ 右=预览（提示层不可点）。 */
              <MobileFadePanels hasLeft={picked !== null}>
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  {picked && finderCols.length > 0 ? (
                    <FinderColumnList
                      entries={finderCols[0]!.entries}
                      loading={finderCols[0]!.loading}
                      activePath={dir}
                      onOpen={(p) => {
                        setQuery('');
                        setDir(p);
                      }}
                    />
                  ) : (
                    projectList
                  )}
                </div>
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  {/* 「到底」态：中栏整个切进文件预览（路径/渲染⇄原始/查找/正文满宽） */}
                  {viewing ? (
                    previewPane
                  ) : picked ? (
                    listPane
                  ) : (
                    projectList
                  )}
                </div>
                {viewing ? mobileMetaPane : previewPane}
              </MobileFadePanels>
            )}
          </div>
          {/* 底条：条数 / 截断提示（全项目第一屏不摆——还没有「条数」可数） */}
          <div className={cn('shrink-0 items-center gap-2 border-t border-edge/[0.06] px-3 py-1.5 text-10 text-neutral-600', picked ? 'flex' : projectList ? 'hidden' : 'flex')}>
          </div>
          {/* 底条：条数 / 截断提示 */}
          <div className="flex shrink-0 items-center gap-2 border-t border-edge/[0.06] px-3 py-1.5 text-10 text-neutral-600">
            <span>
              {query
                ? t(capped ? 'tasks.fileHitsTop' : 'tasks.fileHits', { n: total })
                : t('tasks.fileCount', { n: total })}
            </span>
            {truncated && <span className="text-amber-500/80">{t('tasks.fileTruncated')}</span>}
            {/* 按键说明逐块摆：一整串挤在一格里，深色底上等于一团灰字 */}
            <span className="ml-auto hidden items-center gap-1 lg:flex">
              {t('tasks.fileHintBrowse')
                .split(' · ')
                .map((chunk) => (
                  <kbd
                    key={chunk}
                    className="rounded border border-edge/[0.14] bg-neutral-950 px-1.5 py-0.5 font-sans text-10 font-normal text-neutral-400"
                  >
                    {chunk}
                  </kbd>
                ))}
            </span>
          </div>
        </div>
        <FileRowMenu
          menu={rowMenuApi.rowMenu}
          menuRef={rowMenuApi.rowMenuRef}
          activeProjectId={activeProjectId}
          root={root}
          onClose={rowMenuApi.closeRowMenu}
        />
    </FileBrowserDialog>
  );
}
