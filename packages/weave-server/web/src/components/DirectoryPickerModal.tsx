import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { FileColumnsBrowser, MobileFadePanels, useColumnWidths } from '@/components/FileColumnsBrowser';
import { Overlay } from '@/components/ui/overlay';
import { isImeComposing, isTextInputTarget, useDocumentKeydown } from '@/components/picker/use-document-keydown';
import { ChevronLeft } from 'lucide-react';
import { loadDirHistory, pushDirHistory, type FileHistoryEntry } from '@/lib/file-history';
import { cleanPath, makeLongPress, nameOf, type QuickMenu } from './directory-picker/helpers';
import { useDirectoryPickerData } from './directory-picker/useDirectoryPickerData';
import { QuickAccessChips, QuickAccessList, useQuickAccess } from './directory-picker/QuickAccess';
import { DirList } from './directory-picker/DirList';
import { PreviewColumn } from './directory-picker/PreviewColumn';
import { QuickAccessMenu } from './directory-picker/QuickAccessMenu';
import { PickerHeader } from './directory-picker/PickerHeader';
import { PickerFooter } from './directory-picker/PickerFooter';

export { cleanPath } from './directory-picker/helpers';

interface DirectoryPickerModalProps {
  open: boolean;
  onClose: () => void;
  /** Called with the checked absolute paths when the user confirms. */
  onConfirm: (paths: string[]) => void;
  /** Paths already registered as libraries — shown greyed out, re-check skipped. */
  existingPaths?: string[];
}

/**
 * Cross-platform in-browser folder picker: quick-access roots on the left,
 * the file-browser three-column state machine in the main area (聚焦渲染、
 * 点击进入 — same as FileBrowserModal). Folders only, multi-select via
 * checkboxes. Directory listings are fetched live per navigation — no cache.
 */
export function DirectoryPickerModal({
  open,
  onClose,
  onConfirm,
  existingPaths = [],
}: DirectoryPickerModalProps) {
  /** 当前浏览目录；null = 快访根选择态（中栏列根）。 */
  const [curDir, setCurDir] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  /** 顶部完整路径行：树里勾选时显示该文件夹，也可直接粘贴一个路径加入选择。 */
  const [pathInput, setPathInput] = useState('');
  /** 复制/历史（与文件浏览器统一：路径文本右侧两枚小按钮）；历史 = 最近选择的目录。 */
  const [dirHistory, setDirHistory] = useState<FileHistoryEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [quickMenu, setQuickMenu] = useState<QuickMenu | null>(null);
  /** 中栏|预览列两道分栏宽（文件浏览器同款 hook）：比例基准 = 弹窗实宽（百分比
   *  弹窗 ≠ 视口宽，相对视口算会在弹窗里整体错位），拖动落账也按弹窗宽回比例。 */
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [dialogW, setDialogW] = useState(0);
  useEffect(() => {
    if (!open) return;
    const el = dialogRef.current;
    if (!el) return;
    const measure = () => setDialogW(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);
  const { leftW, setLeftW, previewW, setPreviewW } = useColumnWidths(
    'weave:picker-columns',
    dialogW > 0 ? dialogW : undefined,
  );
  /** 键盘导航接管标记（悬停不许抢回选中）。 */
  const kbdNav = useRef(false);
  const isDesktop = useUiMode().layout === 'desktop';
  const t = useT();

  const { roots, entries, loading, error, subEntries, subLoading } = useDirectoryPickerData({
    open,
    curDir,
    focused,
  });
  const { quickAccess, addQuickAccess, removeQuickAccess } = useQuickAccess(open);

  useEffect(() => {
    if (!open) return;
    setDirHistory(loadDirHistory());
    setCurDir(null);
    setFocused(null);
    setSelected([]);
    setPathInput('');
    setHistoryOpen(false);
  }, [open]);

  const toggleCheck = useCallback((dirPath: string) => {
    kbdNav.current = true;
    setSelected((prev) => {
      const on = !prev.includes(dirPath);
      const next = on ? [...prev, dirPath] : prev.filter((p) => p !== dirPath);
      setPathInput(next.length > 0 ? next[next.length - 1]! : '');
      return next;
    });
  }, []);

  const goUp = useCallback(() => {
    kbdNav.current = false;
    setFocused(null);
    if (curDir === null) return;
    // 退到根 = 回快访根选择态（中栏列根），再退才轮到关弹窗
    const slash = Math.max(curDir.lastIndexOf('\\'), curDir.lastIndexOf('/'));
    setCurDir(slash > 2 ? curDir.slice(0, slash) : null);
  }, [curDir]);

  /** 顶行提交：粘贴的路径（资源管理器带引号形也认）加进选择，已添加的忽略。 */
  const commitPath = useCallback(() => {
    const p = cleanPath(pathInput);
    setPathInput(p);
    if (!p || selected.includes(p) || existingPaths.includes(p)) return;
    setSelected([...selected, p]);
  }, [pathInput, selected, existingPaths]);

  const closeQuickMenu = useCallback(() => setQuickMenu(null), []);

  // 移动端长按 = 右键（加入快速访问）。
  const coarse = useUiMode().input === 'touch';
  const longPressProps = useCallback(
    (fire: (x: number, y: number) => void) => makeLongPress(fire, coarse),
    [coarse],
  );

  const openQuickMenuFor = useCallback(
    (dirPath: string, x: number, y: number): void => {
      setQuickMenu({ x, y, addPath: dirPath });
    },
    [],
  );

  const openRemoveMenu = useCallback(
    (dirPath: string, x: number, y: number): void => {
      setQuickMenu({ x, y, removePath: dirPath });
    },
    [],
  );

  /** 中栏行（目录行）：单击 = 聚焦（右栏渲染子目录）；双击/→ = 进入；
   *  勾选框 = 选中。进入与聚焦是两件事（文件浏览器同一套状态机）。 */
  const enterDir = useCallback((dirPath: string) => {
    kbdNav.current = false;
    setFocused(null);
    setCurDir(dirPath);
  }, []);

  const navigateTo = useCallback((dirPath: string) => {
    kbdNav.current = false;
    setFocused(null);
    setCurDir(dirPath);
  }, []);

  const rootItems = useMemo(
    () => [
      ...roots.map((r) => ({ path: r.path, name: nameOf(r.path) })),
      ...quickAccess.map((p) => ({ path: p, name: nameOf(p) })),
    ],
    [roots, quickAccess],
  );
  const middleItems = useMemo(
    () => (curDir === null ? rootItems : entries.map((c) => ({ path: c.path, name: c.name }))),
    [curDir, rootItems, entries],
  );

  // 方向键导航（文件浏览器同款）：↑↓ 移动聚焦，→ 进入，← 退上级，
  // Enter/空格 勾选。挂 document 捕获阶段：焦点在哪儿都还能用键盘。
  useDocumentKeydown((e) => {
    if (!open) return;
    if (isImeComposing(e)) return;
    if (isTextInputTarget(e.target)) return;
    const list = middleItems;
    const at = focused ? list.findIndex((x) => x.path === focused) : -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      kbdNav.current = true;
      const next = list.length === 0 ? null : list[Math.max(0, Math.min(list.length - 1, (at < 0 ? (e.key === 'ArrowDown' ? -1 : 0) : at) + (e.key === 'ArrowDown' ? 1 : -1)))];
      setFocused(next?.path ?? null);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (focused) enterDir(focused);
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goUp();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (focused) {
        if (curDir === null) enterDir(focused);
        else toggleCheck(focused);
      }
      return;
    }
  });

  const existing = useMemo(() => new Set(existingPaths), [existingPaths]);

  const handleConfirm = useCallback(() => {
    onConfirm(selected);
    // 最近选择账（复制/历史按钮的数据源）：确认才算「选择过」。
    for (const p of selected) setDirHistory(pushDirHistory({ path: p, name: nameOf(p) }));
    setSelected([]);
    setPathInput('');
  }, [onConfirm, selected]);

  if (!open) return null;

  // Portal to document.body: the panel <aside> uses .frosted (backdrop-filter),
  // which becomes the containing block for fixed descendants — without the
  // portal the modal would be clipped to the right panel instead of the page.
  // z-[65]：常从资源市场弹层（z-[60]）内唤起，必须盖过它；tooltip（z-[70]）仍在其上。
  // stopPropagation：portal 的合成事件沿 React 父链冒泡——本组件作为 MarketModal
  // 的子组件挂树，不拦的话选择器里任何一击都会冒到市场根 onClick={onClose}，
  // 把整个市场连同本弹层一起关掉（「点一下就全消失」的根因）。
  return (
    <Overlay
      open={open}
      onClose={onClose}
      zIndex={65}
      containerClassName="inset-0 flex items-center justify-center p-3 lg:p-6 max-lg:p-0"
      className="contents"
      stopPropagation
    >
      {/* 桌面按屏幕百分比（76%×78%，窄屏百分比会太小 → min-w/min-h 兜底）；<lg 全屏。 */}
      <div
        ref={dialogRef}
        className="relative w-[76%] h-[78%] min-w-[560px] min-h-[440px] max-w-[1600px] rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac overflow-hidden flex flex-col max-lg:h-[100dvh] max-lg:max-h-none max-lg:max-w-none max-lg:max-w-[100vw] max-lg:w-full max-lg:min-w-0 max-lg:min-h-0 max-lg:rounded-none max-lg:border-0"
      >
        <PickerHeader
          curDir={curDir}
          onUp={goUp}
          onClose={onClose}
          pathInput={pathInput}
          onPathInputChange={setPathInput}
          onCommitPath={commitPath}
          selected={selected}
          historyOpen={historyOpen}
          onToggleHistory={() => setHistoryOpen((v) => !v)}
          dirHistory={dirHistory}
          onHistoryOpen={(e) => {
            setHistoryOpen(false);
            setPathInput(e.path);
          }}
          onHistoryClose={() => setHistoryOpen(false)}
        />

        {/* 体：快访侧栏 | 当前目录 | 聚焦预览。桌面三栏（文件浏览器同款状态机：
            聚焦渲染、点击进入），中栏可操作；<lg 三栏窄排，左右渐隐提示层，
            根选择态中栏列根（与文件浏览器的「项目列表=中栏」同构）。 */}
        <div className="flex-1 flex min-h-0">
          {isDesktop ? (
            <div className="flex min-h-0 min-w-0 flex-1">
              <div className="flex h-full min-w-0 shrink-0 flex-col border-r border-edge/[0.18]">
                <p className="px-2.5 pt-2 pb-1 text-10 font-medium uppercase tracking-wide text-neutral-500">
                  {t('picker.quickAccess')}
                </p>
                <QuickAccessList
                  roots={roots}
                  quickAccess={quickAccess}
                  onNavigate={navigateTo}
                  onRemoveMenu={openRemoveMenu}
                  longPressProps={longPressProps}
                />
              </div>
              <FileColumnsBrowser
                parentCol={
                  curDir === null ? null : (
                    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
                      <li className="px-2.5 py-1">
                        <button
                          type="button"
                          onClick={() => {
                            kbdNav.current = false;
                            setFocused(null);
                            setCurDir(null);
                          }}
                          className="flex w-full items-center gap-1 px-1 py-0.5 text-left text-11 text-neutral-400 hover:text-neutral-200"
                        >
                          <ChevronLeft className="h-3 w-3 shrink-0" />
                          <span className="truncate">{t('picker.quickAccess')}</span>
                        </button>
                      </li>
                      <li className="px-2.5 pb-1">
                        <span className="block truncate font-mono text-11 text-neutral-400" title={curDir}>
                          {curDir}
                        </span>
                      </li>
                    </ul>
                  )
                }
                parentRootLabel={t('picker.quickAccess')}
                middleCol={
                  <DirList
                    items={middleItems}
                    checkable={curDir !== null}
                    loading={loading}
                    error={error}
                    selected={selected}
                    existing={existing}
                    focused={focused}
                    isDesktop={isDesktop}
                    kbdNav={kbdNav}
                    onFocus={setFocused}
                    onEnter={enterDir}
                    onToggleCheck={toggleCheck}
                    onOpenMenu={openQuickMenuFor}
                    longPressProps={longPressProps}
                  />
                }
                previewCol={
                  <div className="pointer-events-none flex min-h-0 flex-1 flex-col opacity-40">
                    <PreviewColumn focused={focused} subEntries={subEntries} subLoading={subLoading} />
                  </div>
                }
                leftW={leftW}
                onLeftResize={(d) => setLeftW(leftW + d)}
                previewW={previewW}
                onPreviewResize={(d) => setPreviewW(previewW - d)}
              />
            </div>
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <QuickAccessChips
                roots={roots}
                quickAccess={quickAccess}
                onNavigate={navigateTo}
                onRemoveMenu={(p, x, y) => setQuickMenu({ x, y, removePath: p })}
                longPressProps={longPressProps}
              />
              <MobileFadePanels hasLeft={false}>
                <div className="hidden" />
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  <DirList
                    items={middleItems}
                    checkable={curDir !== null}
                    loading={loading}
                    error={error}
                    selected={selected}
                    existing={existing}
                    focused={focused}
                    isDesktop={isDesktop}
                    kbdNav={kbdNav}
                    onFocus={setFocused}
                    onEnter={enterDir}
                    onToggleCheck={toggleCheck}
                    onOpenMenu={openQuickMenuFor}
                    longPressProps={longPressProps}
                  />
                </div>
                <div className="pointer-events-none flex min-h-0 flex-1 flex-col opacity-40">
                  <PreviewColumn focused={focused} subEntries={subEntries} subLoading={subLoading} />
                </div>
              </MobileFadePanels>
            </div>
          )}
        </div>

        <PickerFooter
          selected={selected}
          error={error}
          onRemove={toggleCheck}
          onClose={onClose}
          onConfirm={handleConfirm}
        />

        {quickMenu && (
          <QuickAccessMenu
            menu={quickMenu}
            quickAccess={quickAccess}
            onAdd={addQuickAccess}
            onRemove={removeQuickAccess}
            onClose={closeQuickMenu}
          />
        )}
      </div>
    </Overlay>
  );
}
