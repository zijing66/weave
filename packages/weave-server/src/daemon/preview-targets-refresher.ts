import type { DataBus } from './data-bus.js';
import type { PreviewCandidate } from '../runtime/screen/discover.js';

/**
 * PreviewTargetsRefresher — 预览目标监听：前端不轮询，后端在有人看（有 SSE
 * 客户端）时定期现扫，目标集合或健康态变化才经 push 'previewTargets' 推绝对值
 * 快照（前端直接写状态）。选择器打开期间切到快扫间隔并立即补上次快照。
 *
 * 发现本身要 spawn 进程表与窗口 sidecar（实测 2–3s），所以常驻路径间隔放宽，
 * 只在选择器打开（POST /preview-targets/watch 开关）时加速；采集器状态事件
 * 单独订阅，变化即重推快照、不再重扫。
 */

export interface PreviewTargetHealth {
  status: 'ok' | 'unavailable';
  reason?: string;
  at?: number;
}

export interface PreviewTargetsRefresherOptions {
  /** 常驻刷新间隔，ms。默认 15s（角标滞后可接受，避免频繁 spawn）。 */
  intervalMs?: number;
  /** 选择器打开时的快扫间隔，ms。默认 2s（发现本身耗时另计）。 */
  fastIntervalMs?: number;
  /** 是否值得探测（一般为「有 SSE 客户端」）。缺省恒真（测试用）。 */
  shouldRun?: () => boolean;
  /** 新客户端接入时快照的「够新鲜」窗，ms：窗内只补帧不重探。缺省 30s。 */
  joinFreshnessMs?: number;
  /** 采集器健康态（key → health）；有值时覆盖发现探测结果。 */
  healthOf?: (key: string) => PreviewTargetHealth | null;
  /** 采集器健康态变化订阅：变化即重推上次快照，不重扫。 */
  subscribeHealth?: (listener: () => void) => () => void;
}

/** 发现探测本身能判定的原因：窗口已恢复/端口已可达时以新一轮发现为准。 */
function probeDetectable(reason?: string): boolean {
  const text = reason ?? '';
  return (
    text.startsWith('window-minimized') ||
    text.startsWith('cdp-unreachable') ||
    text.startsWith('http-unreachable') ||
    text.startsWith('Debug port is not reachable') ||
    text.includes('process is not running')
  );
}

/** 把采集器健康态叠到发现结果上（采集器状态比发现探测更贴近实际出帧能力）。 */
export function applyPreviewHealth(
  targets: PreviewCandidate[],
  healthOf?: (key: string) => PreviewTargetHealth | null,
  scannedAt = 0,
): PreviewCandidate[] {
  if (!healthOf) return targets;
  return targets.map((target) => {
    const health = healthOf(target.key);
    if (!health) return target;
    if (health.status === 'ok') {
      if (target.status === 'unavailable' && (health.at ?? 0) <= scannedAt) return target;
      return { ...target, status: 'ok', reason: undefined };
    }
    if (probeDetectable(health.reason) && (health.at ?? 0) <= scannedAt) return target;
    return { ...target, status: 'unavailable', reason: health.reason };
  });
}

export class PreviewTargetsRefresher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private watching = false;
  private stopped = false;
  private last: PreviewCandidate[] | null = null;
  private lastRaw: PreviewCandidate[] | null = null;
  private lastAt = 0;
  private lastFingerprint: string | null = null;
  private healthUnsub: (() => void) | null = null;

  constructor(
    private readonly snapshot: () => Promise<PreviewCandidate[]>,
    private readonly bus: DataBus,
    private readonly options: PreviewTargetsRefresherOptions = {},
  ) {}

  /** 上次成功快照（null = 还没探过）。 */
  get lastSnapshot(): PreviewCandidate[] | null {
    return this.last;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    if (!this.healthUnsub && this.options.subscribeHealth) {
      this.healthUnsub = this.options.subscribeHealth(() => this.repush());
    }
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.watching = false;
    this.clearTimer();
    this.healthUnsub?.();
    this.healthUnsub = null;
  }

  /** 新 SSE 客户端接入：先补上次快照（无则跳过），随后后台对一次账。 */
  onSubscriberJoin(): void {
    if (this.last !== null) {
      this.lastFingerprint = JSON.stringify(this.last);
      this.bus.emit({ key: 'previewTargets', payload: { targets: this.last } });
    }
    const fresh = this.last !== null && Date.now() - this.lastAt < (this.options.joinFreshnessMs ?? 30_000);
    if (!fresh) void this.tick(false);
  }

  /** 选择器打开/关闭：打开时立即补上次快照并切快扫，关闭回到常驻间隔。 */
  setWatching(active: boolean): void {
    if (this.watching === active) {
      if (active) void this.tick(false);
      return;
    }
    this.watching = active;
    if (active) {
      if (this.last !== null) this.push(this.last, true);
      void this.tick(false);
    }
    this.schedule();
  }

  /** 用户动作/实例起停后立刻对账：只在变化时推。 */
  async refreshNow(): Promise<void> {
    await this.tick(false);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    this.clearTimer();
    if (this.stopped) return;
    const ms = this.watching
      ? (this.options.fastIntervalMs ?? 2_000)
      : (this.options.intervalMs ?? 15_000);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick(false);
    }, ms);
    this.timer.unref?.();
  }

  private push(targets: PreviewCandidate[], force: boolean): void {
    const fingerprint = JSON.stringify(targets);
    if (!force && fingerprint === this.lastFingerprint) return;
    this.lastFingerprint = fingerprint;
    this.bus.emit({ key: 'previewTargets', payload: { targets } });
  }

  /** 采集器健康态变了：用上次发现结果重算并推绝对值快照（不重扫）。 */
  private repush(): void {
    if (this.lastRaw === null) return;
    const targets = applyPreviewHealth(this.lastRaw, this.options.healthOf, this.lastAt);
    this.last = targets;
    this.push(targets, false);
  }

  /** 一轮发现（防重入；失败不推不抛，下个周期重试）。 */
  async tick(force = false): Promise<void> {
    if (this.running) return;
    const shouldRun = this.options.shouldRun;
    if (shouldRun && !shouldRun()) {
      this.schedule();
      return;
    }
    this.running = true;
    try {
      const raw = await this.snapshot();
      this.lastRaw = raw;
      this.lastAt = Date.now();
      const targets = applyPreviewHealth(raw, this.options.healthOf, this.lastAt);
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
