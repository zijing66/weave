export interface ScreenTarget {
  instanceId: string;
  label: string;
  transport?: 'webrtc' | 'jpeg';
  source?: 'browser' | 'desktop' | 'cdp';
  peerId?: string;
  target?: string;
  projectId?: number;
  scope?: string;
}

export function targetKeyOf(target: ScreenTarget): string {
  const base = `${target.peerId ?? ''}|${target.projectId ?? 0}|${target.target ?? target.instanceId}`;
  return target.scope ? `${base}|${target.scope}` : base;
}
