/**
 * 采集器公共面：浏览器源（CDP screencast）与桌面源（sidecar）同形，registry
 * 只认这一份；传输差异由调用方按 source 决定。
 */

export interface CaptureConfig {
  maxWidth: number;
  quality: number;
  fps: number;
}

export type CaptureStatus = 'starting' | 'streaming' | 'stalled' | 'failed' | 'closed';

export type ScreenSource = 'browser' | 'desktop';

export interface ScreenCapture {
  start(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  setConfig(patch: Partial<CaptureConfig>): Promise<void>;
  destroy(): Promise<void>;
  readonly lastFrameAgeMs: number;
  readonly lastAckAgeMs: number;
}
