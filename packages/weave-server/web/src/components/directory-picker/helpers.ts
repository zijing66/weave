import type { TouchEvent } from 'react';
import type { BrowseRoot } from '@/lib/api';
import type { MessageKey } from '@/i18n/dict';
import { Download, FileText, HardDrive, Home, Library, Monitor } from 'lucide-react';

export const ROOT_LABELS: Record<BrowseRoot['kind'], { labelKey: MessageKey; icon: typeof Home }> = {
  home: { labelKey: 'picker.home', icon: Home },
  desktop: { labelKey: 'picker.desktop', icon: Monitor },
  downloads: { labelKey: 'picker.downloads', icon: Download },
  documents: { labelKey: 'picker.documents', icon: FileText },
  'library-parent': { labelKey: 'picker.libraryParent', icon: Library },
  drive: { labelKey: 'picker.drive', icon: HardDrive },
  root: { labelKey: 'picker.root', icon: HardDrive },
};

export const ROOT_ORDER: BrowseRoot['kind'][] = [
  'home',
  'desktop',
  'downloads',
  'documents',
  'library-parent',
  'drive',
  'root',
];

/** 用户自加的快速访问项（行右键添加）：纯前端偏好，localStorage 记忆。 */
const QUICK_ACCESS_KEY = 'weave:pickerQuickAccess';

export function loadQuickAccess(): string[] {
  try {
    const raw = localStorage.getItem(QUICK_ACCESS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((p): p is string => typeof p === 'string' && !!p) : [];
  } catch {
    return [];
  }
}

export function saveQuickAccess(list: string[]): void {
  try {
    localStorage.setItem(QUICK_ACCESS_KEY, JSON.stringify(list));
  } catch {
    // 存不进去就只活这一局（隐私模式等），不弹错
  }
}

/** 长按 = 移动端右键等价手势（§11 触屏右键等价手势）：按住 500ms 触发一次，
 *  触发后轻微震动反馈；移动超过阈值算滚动、取消。纯闭包工厂（绝不用 hook——
 *  行循环里每行一份，hook 数会随行数漂移，React #310 白屏就是这么来的）。 */
export function makeLongPress(onLongPress: (x: number, y: number) => void, enabled: boolean) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startPos: { x: number; y: number } | null = null;
  const clear = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    startPos = null;
  };
  return {
    onTouchStart: (e: TouchEvent): void => {
      if (!enabled) return;
      const t0 = e.touches[0];
      if (!t0) return;
      startPos = { x: t0.clientX, y: t0.clientY };
      timer = setTimeout(() => {
        timer = null;
        if (startPos) {
          onLongPress(startPos.x, startPos.y);
          startPos = null;
          navigator.vibrate?.(10);
        }
      }, 500);
    },
    onTouchMove: (e: TouchEvent): void => {
      const t0 = e.touches[0];
      if (!startPos || !t0) return;
      if (Math.abs(t0.clientX - startPos.x) + Math.abs(t0.clientY - startPos.y) > 12) clear();
    },
    onTouchEnd: clear,
    onTouchCancel: clear,
  };
}

/** 右键菜单锚点（视口坐标）。 */
export interface QuickMenu {
  x: number;
  y: number;
  /** 待添加进快访的路径（添加菜单）；null = 快访自定义项的移除菜单。 */
  addPath?: string;
  removePath?: string;
}

/** 粘贴来的路径多为资源管理器「复制为路径」形（整体带引号、Windows 带尾分隔符）。 */
export function cleanPath(raw: string): string {
  const p = raw.trim().replace(/^"(.*)"$/s, '$1');
  if (/^[a-zA-Z]:[\\/]$/.test(p)) return p;
  return p.replace(/[\\/]+$/, '').trim();
}

export const nameOf = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
