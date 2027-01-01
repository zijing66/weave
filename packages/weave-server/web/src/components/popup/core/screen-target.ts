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

/** 去掉会话 scope 的键：同一目标在不同预览面之间判重。 */
export function baseTargetKeyOf(target: ScreenTarget): string {
  return targetKeyOf({ ...target, scope: undefined });
}
