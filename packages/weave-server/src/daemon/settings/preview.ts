/** 实时预览的画质档（浏览器源与桌面源分开）；宽度封顶 1920，帧率/质量有界。 */
export interface PreviewSettings {
  browser: { maxWidth: number; quality: number; fps: number; transport: 'webrtc' | 'jpeg' };
  desktop: { maxWidth: number; quality: number; fps: number };
}

export const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = {
  browser: { maxWidth: 1280, quality: 60, fps: 30, transport: 'webrtc' },
  desktop: { maxWidth: 1280, quality: 60, fps: 15 },
};

/** preview 段归一：数值夹取（宽 320-1920 / 质量 10-100 / 帧率 1-60），坏值落默认。 */
export function normalizePreview(raw: unknown): PreviewSettings {
  const obj = (raw ?? {}) as Partial<PreviewSettings>;
  const clamp = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
  const browser = (obj.browser ?? {}) as Partial<PreviewSettings['browser']>;
  const desktop = (obj.desktop ?? {}) as Partial<PreviewSettings['desktop']>;
  return {
    browser: {
      maxWidth: clamp(browser.maxWidth, 320, 1920, DEFAULT_PREVIEW_SETTINGS.browser.maxWidth),
      quality: clamp(browser.quality, 10, 100, DEFAULT_PREVIEW_SETTINGS.browser.quality),
      fps: clamp(browser.fps, 1, 60, DEFAULT_PREVIEW_SETTINGS.browser.fps),
      transport: browser.transport === 'jpeg' ? 'jpeg' : 'webrtc',
    },
    desktop: {
      maxWidth: clamp(desktop.maxWidth, 320, 1920, DEFAULT_PREVIEW_SETTINGS.desktop.maxWidth),
      quality: clamp(desktop.quality, 10, 100, DEFAULT_PREVIEW_SETTINGS.desktop.quality),
      fps: clamp(desktop.fps, 1, 60, DEFAULT_PREVIEW_SETTINGS.desktop.fps),
    },
  };
}
