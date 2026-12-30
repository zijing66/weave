/**
 * 采集器公共面：浏览器源（CDP screencast，自起或附着已有浏览器）与桌面源
 * （sidecar）同形，registry 只认这一份；传输差异由调用方按 source 决定。
 */

export interface CaptureConfig {
  maxWidth: number;
  quality: number;
  fps: number;
}

export type CaptureStatus = 'starting' | 'streaming' | 'stalled' | 'failed' | 'closed';

/** browser = 自起 headless 浏览器；cdp = 附着已有浏览器的调试口；desktop = 窗口。 */
export type ScreenSource = 'browser' | 'cdp' | 'desktop';

/** 预览目标：launch 实例，或按进程发现的 pid / CDP 口 / URL / 整个桌面。 */
export type ScreenTargetSpec = (
  | { kind: 'instance'; instanceId: string }
  | { kind: 'pid'; pid: number; windowId?: number }
  | { kind: 'cdp'; port: number }
  | { kind: 'url'; url: string }
  | { kind: 'desktop'; displayId?: number }
) & { scope?: string };

/** 目标的稳定键（registry 的账键 = projectId + 它）。 */
export function targetKeyOf(spec: ScreenTargetSpec): string {
  switch (spec.kind) {
    case 'instance':
      return spec.instanceId;
    case 'pid':
      return spec.windowId !== undefined ? `pid:${spec.pid}:${spec.windowId}` : `pid:${spec.pid}`;
    case 'cdp':
      return `cdp:${spec.port}`;
    case 'url':
      return `url:${spec.url}`;
    case 'desktop':
      return spec.displayId !== undefined ? `desktop:${spec.displayId}` : 'desktop';
  }
}

/** 采集账键：同一目标在会话预览/全局画面墙各持独立采集实例（scope 隔离）。 */
export function scopedTargetKeyOf(spec: ScreenTargetSpec): string {
  return spec.scope ? `${targetKeyOf(spec)}@${spec.scope}` : targetKeyOf(spec);
}

export interface ScreenCapture {
  start(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  setConfig(patch: Partial<CaptureConfig>): Promise<void>;
  destroy(): Promise<void>;
  readonly lastFrameAgeMs: number;
  readonly lastAckAgeMs: number;
}
