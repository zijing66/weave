import type {
  Dispatch,
  MutableRefObject,
  RefObject,
  SetStateAction,
} from 'react';
import type { ProjectFileEntry, ProjectRow, SearchFileHit } from '@/lib/api';
import { isImeComposing, isTextInputTarget, useDocumentKeydown } from '@/components/picker/use-document-keydown';

interface FileBrowserKeyboardParams {
  searchRef: RefObject<HTMLInputElement | null>;
  projectListShown: boolean;
  fileHits: SearchFileHit[] | null;
  projects?: ProjectRow[];
  projectRows: ProjectRow[];
  projSelected: number;
  setProjSelected: Dispatch<SetStateAction<number>>;
  focused: ProjectRow | null;
  dwellFocus: (p: ProjectRow) => void;
  entries: ProjectFileEntry[];
  selected: number;
  setSelected: Dispatch<SetStateAction<number>>;
  viewing: ProjectFileEntry | null;
  setViewing: Dispatch<SetStateAction<ProjectFileEntry | null>>;
  kbdNav: MutableRefObject<boolean>;
  userTouched: MutableRefObject<boolean>;
  setQuery: Dispatch<SetStateAction<string>>;
  pickProject: (p: ProjectRow, targetPath?: string) => void;
  enter: (entry: ProjectFileEntry) => void;
  goUp: () => void;
}

/** 方向键/回车的导航。挂 document 捕获阶段：点空白处焦点会落到 `body`，
 *  那时事件目标的祖先链上没有弹窗，容器级监听根本收不到——只有 document 级
 *  才保证焦点在哪都还能用键盘。查找 / 跳行那两个小输入框除外：那里打的是字，
 *  方向键归光标。 */
export function useFileBrowserKeyboard({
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
}: FileBrowserKeyboardParams) {
  const onKeyDown = (e: KeyboardEvent): void => {
    // 输入法组字中的方向键/回车是宿主输入法的，不抢
    if (isImeComposing(e)) return;
    // 查找 / 跳行那两个小输入框里，方向键归光标（它们有自己的 Enter 处理）；
    // 搜索框不同：打完词按 ↓ 进列表是主路径，故它下面的方向键照样算导航
    const inInput = isTextInputTarget(e.target);
    if (inInput && e.target !== searchRef.current) return;
    // 全项目第一屏：搜索态 ↑↓/Enter 走跨项目文件命中；否则走项目列表
    if (projectListShown) {
      const hits = fileHits;
      if (hits) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          kbdNav.current = true;
          const step = e.key === 'ArrowDown' ? 1 : -1;
          setProjSelected((i) => Math.min(hits.length - 1, Math.max(0, i + step)));
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const hit = hits[projSelected];
          const proj = hit && projects?.find((p) => p.id === hit.projectId);
          if (proj) pickProject(proj, hit.path);
          return;
        }
      } else {
        const list = projectRows;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          kbdNav.current = true;
          const step = e.key === 'ArrowDown' ? 1 : -1;
          const at = Math.min(list.length - 1, Math.max(0, projSelected + step));
          setProjSelected(at);
          // 键盘与 hover 同窗：高亮即时，内容落定后才换（↑↓ 连按只加载停下那条）
          const proj: ProjectRow | undefined = list[at];
          if (proj && focused !== proj) dwellFocus(proj);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          const hit = list[projSelected];
          if (hit) pickProject(hit);
          return;
        }
        if (e.key === 'ArrowRight') {
          // → = 进入聚焦（选中）的项目：与点击同一条路，切进三栏文件树态
          e.preventDefault();
          const hit = projectRows[projSelected];
          if (hit) pickProject(hit);
          return;
        }
        if (e.key === 'ArrowLeft') {
          // 首屏没有更上一层：只吞键，不给任何反应
          e.preventDefault();
          return;
        }
      }
    } else {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // 「到底」态中栏是文件预览：↑↓ 归预览（滚动/移动光标），不切文件
        if (viewing) return;
        e.preventDefault();
        // 键盘接管：此后鼠标只是停着不动（悬停）就不许把选中抢回去
        kbdNav.current = true;
        const step = e.key === 'ArrowDown' ? 1 : -1;
        userTouched.current = true;
        setSelected((i) => Math.min(entries.length - 1, Math.max(0, i + step)));
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        // 「到底」态：← 先退回目录列表（与头部返回键同链），再 ← 才是 goUp
        if (viewing) {
          setViewing(null);
          return;
        }
        goUp();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const hit = entries[selected];
        if (hit) enter(hit);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const hit = entries[selected];
        // 目录 = 下钻；文件 = 到底态（与 Enter/双击同一条路：预览进中栏、右栏元信息）
        if (hit) enter(hit);
        return;
      }
    }
    // 打进搜索框的字：默认焦点不在输入框（不然空格就成了打字），故可打印字符
    // 一律转过去——打开浏览器直接敲就是了，跟从搜索框里打一样。
    if (!inInput && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setQuery((q) => q + e.key);
      searchRef.current?.focus();
    }
  };

  useDocumentKeydown(onKeyDown);
}
