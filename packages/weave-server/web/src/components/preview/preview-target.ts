import type { PreviewCandidate } from '@/lib/api';
import type { ScreenTarget } from '@/components/popup/core/screen-target';

export type PreviewSource = NonNullable<ScreenTarget['source']>;

/** 预览候选类型 → 画面源（本机目标与远程实例共用同一份映射）。 */
export const PREVIEW_SOURCE_OF: Record<PreviewCandidate['kind'], PreviewSource> = {
  cdp: 'cdp',
  pid: 'desktop',
  url: 'browser',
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
