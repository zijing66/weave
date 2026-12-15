import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_PREVIEW_SETTINGS,
  normalizePreview,
  readDaemonSettings,
  type PreviewSettings,
} from '../../daemon/settings.js';

/**
 * 预览设置三层解析：全局默认（settings 表）→ 项目覆盖（`.weave/preview.json`）
 * → 会话临时（内存）。后者优先；数值在每层读入时归一。
 */

const sessionOverrides = new Map<string, Partial<PreviewSettings>>();

/** 会话临时覆盖（工具栏切档用；会话关闭时清）。 */
export function setSessionPreviewOverride(sessionId: string, patch: Partial<PreviewSettings>): void {
  sessionOverrides.set(sessionId, { ...sessionOverrides.get(sessionId), ...patch });
}

export function clearSessionPreviewOverride(sessionId: string): void {
  sessionOverrides.delete(sessionId);
}

async function readProjectOverride(projectPath: string): Promise<Partial<PreviewSettings> | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(projectPath, '.weave', 'preview.json'), 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Partial<PreviewSettings>) : null;
  } catch {
    return null;
  }
}

function merge(base: PreviewSettings, patch: Partial<PreviewSettings> | null): PreviewSettings {
  if (!patch) return base;
  return normalizePreview({
    browser: { ...base.browser, ...(patch.browser ?? {}) },
    desktop: { ...base.desktop, ...(patch.desktop ?? {}) },
  });
}

export async function previewSettingsFor(projectPath: string | null, sessionId?: string): Promise<PreviewSettings> {
  const global = (await readDaemonSettings()).preview ?? DEFAULT_PREVIEW_SETTINGS;
  const withProject = projectPath ? merge(global, await readProjectOverride(projectPath)) : global;
  return sessionId ? merge(withProject, sessionOverrides.get(sessionId) ?? null) : withProject;
}
