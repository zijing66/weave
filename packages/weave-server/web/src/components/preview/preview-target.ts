import type { PreviewCandidate } from '@/lib/api';
import type { ScreenTarget } from '@/components/popup/core/screen-target';
import type { MessageKey } from '@/i18n/dict';

export type PreviewSource = NonNullable<ScreenTarget['source']>;

/** 预览候选类型 → 画面源（本机目标与远程实例共用同一份映射）。 */
export const PREVIEW_SOURCE_OF: Record<PreviewCandidate['kind'], PreviewSource> = {
  cdp: 'cdp',
  pid: 'desktop',
  url: 'browser',
  desktop: 'desktop',
};

/** 本机可预览候选 → 画面目标（键与传输方式在此一次定死）。 */
export function screenTargetOfCandidate(candidate: PreviewCandidate): ScreenTarget {
  const source = PREVIEW_SOURCE_OF[candidate.kind];
  return {
    instanceId: candidate.key,
    target: candidate.key,
    projectId: 0,
    label: candidate.label,
    source,
    transport: source === 'cdp' ? 'jpeg' : undefined,
  };
}

/** 可预览目标数（不可用目标不计入角标）。 */
export function previewableTargetCount(targets: readonly PreviewCandidate[] | null): number {
  return targets?.filter((target) => target.status !== 'unavailable').length ?? 0;
}

/** 不可用原因 → i18n 文案键。 */
export function previewUnavailableKey(reason?: string): MessageKey {
  const text = reason ?? '';
  if (text.startsWith('window-minimized') || text.includes('window is minimized')) return 'preview.unavailableMinimized';
  if (text.startsWith('permission-denied')) return 'preview.unavailablePermission';
  if (text.startsWith('cdp-unreachable') || text.startsWith('Debug port is not reachable') || text.includes('CDP')) {
    return 'preview.unavailableCdp';
  }
  if (text.includes('process is not running')) return 'preview.unavailableProcess';
  if (text.startsWith('http-unreachable')) return 'preview.unavailableHttp';
  if (text.includes('browser')) return 'preview.unavailableBrowser';
  if (
    text.startsWith('capture-') ||
    text.includes('Graphics capture') ||
    text.includes('no frames received') ||
    text.startsWith('Window capture') ||
    text.startsWith('sidecar') ||
    text.includes('heartbeat') ||
    text.startsWith('window-gone') ||
    text.startsWith('captured window')
  ) {
    return 'preview.unavailableCapture';
  }
  return 'preview.unavailable';
}

/** computer-use 类工具（computer / cua_repl / Playwright MCP / playwright-cli）按 toolInput 认。 */
export function isPreviewTool(frame: { tool?: string; livePayload?: string }): boolean {
  if (frame.tool && (/computer|cua_repl/i.test(frame.tool) || frame.tool.startsWith('mcp__playwright__'))) return true;
  if (frame.tool !== 'Skill' && frame.tool !== 'Bash') return false;
  try {
    const input = JSON.parse(frame.livePayload ?? '') as { skill?: unknown; command?: unknown };
    return (
      (typeof input.skill === 'string' && /playwright/i.test(input.skill)) ||
      (typeof input.command === 'string' && /playwright-cli/.test(input.command))
    );
  } catch {
    return false;
  }
}

/** 远程预览实例 → 画面目标。 */
export function screenTargetOfRemote(input: {
  peerId: string;
  instanceId: string;
  label: string;
  transport?: 'webrtc' | 'jpeg';
  source?: 'browser' | 'desktop';
}): ScreenTarget {
  return {
    instanceId: input.instanceId,
    label: input.label,
    transport: input.transport,
    source: input.source,
    peerId: input.peerId,
  };
}
