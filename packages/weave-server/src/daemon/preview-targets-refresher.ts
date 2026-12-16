import type { DataBus } from './data-bus.js';
import type { PreviewCandidate } from '../runtime/screen/discover.js';

/**
 * PreviewTargetsRefresher — 选择器打开期间的预览目标监听：前端不轮询，
 * 后端在有人看（有 SSE 客户端）且选择器开着时反复现扫，目标集合变化才经
 * push 'previewTargets' 推绝对值快照（前端直接写状态）。
 *
 * 发现本身要 spawn 进程表与窗口 sidecar（实测 2–3s），所以只在选择器打开
 * 期间跑（POST /preview-targets/watch 开关），关掉即停、不常驻。
 */

export interface PreviewTargetsRefresherOptions {
  /** 两轮发现之间的间隔，ms。默认 2s（发现本身耗时另计）。 */
  intervalMs?: number;
  /** 是否值得探测（一般为「有 SSE 客户端」）。缺省恒真（测试用）。 */
  shouldRun?: () => boolean;
}

export class PreviewTargetsRefresher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private watching = false;
  private last: PreviewCandidate[] | null = null;
  private lastFingerprint: string | null = null;

  constructor(
    private readonly snapshot: () => Promise<PreviewCandidate[]>,
    private readonly bus: DataBus,
    private readonly options: PreviewTargetsRefresherOptions = {},
  ) {}

  /** 上次成功快照（null = 还没探过）。 */
  get lastSnapshot(): PreviewCandidate[] | null {
    return this.last;
  }

  /** 选择器打开/关闭。打开时立即补上次快照（若有）并起一轮新发现。 */
  setWatching(active: boolean): void {
    if (this.watching === active) return;
    this.watching = active;
    if (active) {
      if (this.last !== null) this.push(this.last, true);
      void this.tick(false);
    } else {
      this.clearTimer();
    }
  }

  stop(): void {
    this.watching = false;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.watching) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick(false);
    }, this.options.intervalMs ?? 2_000);
    this.timer.unref?.();
  }

  private push(targets: PreviewCandidate[], force: boolean): void {
    const fingerprint = JSON.stringify(targets);
    if (!force && fingerprint === this.lastFingerprint) return;
    this.lastFingerprint = fingerprint;
    this.bus.emit({ key: 'previewTargets', payload: { targets } });
  }

  /** 一轮发现（防重入；失败不推不抛，下个周期重试）。 */
  async tick(force = false): Promise<void> {
    if (!this.watching || this.running) return;
    const shouldRun = this.options.shouldRun;
    if (shouldRun && !shouldRun()) {
      this.schedule();
      return;
    }
    this.running = true;
    try {
      const targets = await this.snapshot();
      if (!this.watching) return;
      this.last = targets;
      this.push(targets, force);
    } catch {
      // 发现失败（进程表/窗口枚举偶发失败）不推不抛：下个周期自会重试
    } finally {
      this.running = false;
      this.schedule();
    }
  }
}
