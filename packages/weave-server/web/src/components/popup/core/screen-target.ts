export interface ScreenTarget {
  instanceId: string;
  label: string;
  transport?: 'webrtc' | 'jpeg';
  source?: 'browser' | 'desktop' | 'cdp';
  peerId?: string;
  target?: string;
  projectId?: number;
}

export function targetKeyOf(target: ScreenTarget): string {
  return `${target.peerId ?? ''}|${target.projectId ?? 0}|${target.target ?? target.instanceId}`;
}
