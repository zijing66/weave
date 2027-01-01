import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import type { ProjectFileEntry } from '@/lib/api';
import { useBackPop } from '@/lib/back-pop';
import { isImeComposing, isTextInputTarget, useDocumentKeydown } from '@/components/picker/use-document-keydown';
import { IMAGE_EXT } from '@/components/file-browser/preview-kind';

/** 键盘导航 / ESC / 移动端返回域：document 捕获监听与弹窗层退出顺序。 */
export function usePickerKeyboard({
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
  bar,
  setBar,
  projectPaneOpen = false,
  onCloseProjectPane,
}: {
  isDesktop: boolean;
  screen: 'list' | 'preview';
  setScreen: Dispatch<SetStateAction<'list' | 'preview'>>;
  query: string;
  setQuery: Dispatch<SetStateAction<string>>;
  dir: string;
  goUp: () => void;
  onClose: () => void;
  searchRef: RefObject<HTMLInputElement | null>;
  kbdNav: MutableRefObject<boolean>;
  current: ProjectFileEntry | undefined;
  entries: ProjectFileEntry[];
  selected: number;
  setSelected: Dispatch<SetStateAction<number>>;
  confirm: (entry: ProjectFileEntry) => void;
  enter: (entry: ProjectFileEntry) => void;
  toggleCurrentPick: (entry: ProjectFileEntry) => void;
  bar: 'find' | 'line' | null;
  setBar: Dispatch<SetStateAction<'find' | 'line' | null>>;
  projectPaneOpen?: boolean;
  onCloseProjectPane?: () => void;
}): void {
  /** ESC 关掉选择器（焦点可能落在预览或哪儿都不在，故挂 document 上）。
   *  小工具条开着时先收它——不然一次 ESC 会连面板一起关掉。 */
  useDocumentKeydown((e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (bar) setBar(null);
    else if (projectPaneOpen) onCloseProjectPane?.();
    else onClose();
  });

  /** 移动端返回键/侧滑：先归弹窗自己的层（工具条 → 预览回列表 → 清搜索 →
   *  回上一级），退无可退才关弹窗——「返回上一级优先」由 onBack 返回 false
   *  表达（层没退完，钩子补一枚历史记录让下一次返回继续归它）。 */
  useBackPop(true, () => {
    if (projectPaneOpen) {
      onCloseProjectPane?.();
      return true;
    }
    if (bar) {
      setBar(null);
      return true;
    }
    if (!isDesktop && screen === 'preview') {
      setScreen('list');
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
    onClose();
    return true;
  });

  /** 方向键/回车/空格的导航。挂 document 捕获阶段：点空白处焦点会落到 `body`，
   *  那时事件目标的祖先链上没有弹窗，容器级监听根本收不到——只有 document 级
   *  才保证焦点在哪都还能用键盘。查找 / 跳行那两个小输入框除外：那里打的是字，
   *  方向键归光标。 */
  const onKeyDown = (e: KeyboardEvent): void => {
    // 输入法组字中的方向键/回车是宿主输入法的，不抢
    if (isImeComposing(e)) return;
    if (projectPaneOpen) return;
    // 查找 / 跳行那两个小输入框里，方向键归光标（它们有自己的 Enter 处理）；
    // 搜索框不同：打完词按 ↓ 进列表是主路径，故它下面的方向键照样算导航
    const inInput = isTextInputTarget(e.target);
    if (inInput && e.target !== searchRef.current) return;
    // 预览文本在场上时 Ctrl+F 查找 / Ctrl+G 跳到行：拦下不给浏览器 find 抢键
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if ((k === 'f' || k === 'g') && current?.kind === 'file' && !IMAGE_EXT.test(current.name)) {
        e.preventDefault();
        e.stopPropagation();
        setBar((b) => (k === 'f' ? (b === 'find' ? null : 'find') : b === 'line' ? null : 'line'));
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      // 键盘接管：此后鼠标只是停着不动（悬停）就不许把选中抢回去
      kbdNav.current = true;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setSelected((i) => Math.min(entries.length - 1, Math.max(0, i + step)));
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goUp();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const hit = entries[selected];
      if (hit) confirm(hit);
      return;
    }
    // 空格 = 加入/移出已选。搜索框里也勾（检索中空格勾选是主路径，检索词要空格
    // 就粘贴）；按钮上的空格是它自己的。
    if (e.key === ' ') {
      if (inInput) {
        if (e.target !== searchRef.current) return;
      } else if (e.target instanceof HTMLElement && e.target.closest('button')) return;
      const hit = entries[selected];
      if (!hit) return;
      e.preventDefault();
      toggleCurrentPick(hit);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const hit = entries[selected];
      if (hit?.kind === 'dir') enter(hit);
      return;
    }
    // 打进搜索框的字：默认焦点不在输入框（不然空格就成了打字），故可打印字符
    // 一律转过去——打开选择器直接敲就是了，跟从搜索框里打一样。触发符除外：
    // '@'/'#' 不是文件名检索词，转进去只会 0 命中、Enter 哑火（2026-12-07 实测
    // 双敲 @ 后列表 0 行回车无反馈）——开着时再敲它就是想选文件。
    if (!inInput && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === '@' || e.key === '#') return;
      e.preventDefault();
      setQuery((q) => q + e.key);
      searchRef.current?.focus();
    }
  };

  useDocumentKeydown(onKeyDown);
}
