import { useEffect } from 'react';
import { navigate, parseRoute } from '@/lib/route';
import type { MainCategory } from '@/components/CategoryBar';

/**
 * 全局快捷键：Ctrl/Cmd+K 搜索、Ctrl/Cmd+B 全项目文件浏览器、Ctrl/Cmd+P 资源市场
 * 整页路由切换。焦点在 Web 终端里时不抢键：xterm 把 Ctrl+字母原样进 PTY
 * （宿主的 Ctrl+K/Ctrl+B/Ctrl+P 是 TUI 快捷键），全局 capture 监听先于 xterm 触发，
 * 不让路宿主永远收不到（实测 Ctrl+B 被截走弹文件浏览器）。
 */
export function useDashboardShortcuts({
  path,
  mainCategory,
  onTogglePalette,
  onToggleBrowser,
}: {
  path: string;
  mainCategory: MainCategory;
  onTogglePalette: () => void;
  onToggleBrowser: () => void;
}) {
  const inTerminalFocus = (e: KeyboardEvent): boolean => {
    const el = e.target as HTMLElement | null;
    return !!el?.closest?.('.xterm');
  };

  // 全局 Ctrl/Cmd+K 开搜索：capture 阶段拦（输入框里的 Ctrl+K 也要归我们——
  // 浏览器默认没有占用它，preventDefault 只是防未来冲突）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (inTerminalFocus(e)) return;
        e.preventDefault();
        onTogglePalette();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onTogglePalette]);

  // 全局 Ctrl/Cmd+B 开全项目文件浏览器（浏览器默认打印在 dashboard 无意义，拦掉）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        if (inTerminalFocus(e)) return;
        e.preventDefault();
        onToggleBrowser();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onToggleBrowser]);

  // Ctrl/Cmd+P：/market ⇄ 回主视图（要读 mainCategory，故在声明之后挂）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        if (inTerminalFocus(e)) return;
        e.preventDefault();
        if (parseRoute(path).kind === 'market') navigate({ kind: 'global', category: mainCategory });
        else navigate({ kind: 'market' });
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [path, mainCategory]);
}
