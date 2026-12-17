import type { PendingQuestionOption } from '@/lib/api';

/** 弹窗尺寸（桌面拖角调整用；h = 0 = 高度随内容，上限由 max-h 兜）。 */
export type PanelSize = { w: number; h: number };

export const SIZE_DEFAULTS: Record<'plain' | 'preview', PanelSize> = {
  plain: { w: 448, h: 0 },
  preview: { w: 880, h: 560 },
};
export const SIZE_MIN = { w: 320, h: 220 };

/** 上限 = 外层 p-4 之内（panel 用 max-h-full 钳到同一界，否则拖出来的值被裁掉）。 */
export const clampSize = (w: number, h: number): PanelSize => ({
  w: Math.min(Math.max(Math.round(w), SIZE_MIN.w), Math.max(SIZE_MIN.w + 40, innerWidth - 32)),
  h: h > 0 ? Math.min(Math.max(Math.round(h), SIZE_MIN.h), Math.max(SIZE_MIN.h + 40, innerHeight - 32)) : 0,
});

export function loadSize(mode: 'plain' | 'preview'): PanelSize {
  try {
    const raw = JSON.parse(localStorage.getItem(`weave:answer-size:${mode}`) ?? 'null') as
      | PanelSize
      | null;
    if (!raw || typeof raw.w !== 'number' || typeof raw.h !== 'number') return SIZE_DEFAULTS[mode];
    return clampSize(raw.w, raw.h);
  } catch {
    return SIZE_DEFAULTS[mode];
  }
}

export function saveSize(mode: 'plain' | 'preview', size: PanelSize): void {
  localStorage.setItem(`weave:answer-size:${mode}`, JSON.stringify(size));
}

/**
 * 预览形态一问的作答下标：高亮选项 + （**填了备注才**带上备注行）；只填备注不选选项
 * 也合法（宿主自己答成 `(notes only)`）。null = 选项与备注都空 = 还没答。
 */
export function previewPickOf(
  options: PendingQuestionOption[],
  picked: number[],
  text: string,
): number[] | null {
  const chosen = picked.filter((i) => !options[i]?.input);
  const notes = options.findIndex((o) => o.input);
  const note = text.trim();
  if (chosen.length === 0) return note && notes >= 0 ? [notes] : null;
  return note && notes >= 0 ? [...chosen, notes] : chosen;
}
