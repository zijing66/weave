export type ProviderLane = 'foreground' | 'background';

export interface ProviderSchedulerRunOptions {
  lane?: ProviderLane;
  priority?: number;
  providerId?: string;
  maxConcurrent?: number;
  signal?: AbortSignal;
}

interface SchedulerTask {
  fn: () => Promise<unknown>;
  lane: ProviderLane;
  priority: number;
  providerId?: string;
  maxConcurrent: number;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onAbort?: () => void;
}

export interface ProviderSchedulerOptions {
  maxConcurrent?: number;
  defaultProviderMaxConcurrent?: number;
}

export class ProviderScheduler {
  private readonly queue: SchedulerTask[] = [];
  private readonly activeByProvider = new Map<string, number>();
  private active = 0;
  private readonly maxConcurrent: number;
  private readonly defaultProviderMaxConcurrent: number;

  constructor(opts: ProviderSchedulerOptions = {}) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
    this.defaultProviderMaxConcurrent = Math.max(1, opts.defaultProviderMaxConcurrent ?? 2);
  }

  run<T>(fn: () => Promise<T>, opts: ProviderSchedulerRunOptions = {}): Promise<T> {
    if (opts.signal?.aborted) return Promise.reject(new Error('request-cancelled'));
    return new Promise<T>((resolve, reject) => {
      const task: SchedulerTask = {
        fn,
        lane: opts.lane ?? 'foreground',
        priority: opts.priority ?? 0,
        providerId: opts.providerId,
        maxConcurrent: Math.max(1, opts.maxConcurrent ?? this.defaultProviderMaxConcurrent),
        signal: opts.signal,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (opts.signal) {
        task.onAbort = () => {
          const idx = this.queue.indexOf(task);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            reject(new Error('request-cancelled'));
          }
        };
        opts.signal.addEventListener('abort', task.onAbort, { once: true });
      }
      this.queue.push(task);
      this.pump();
    });
  }

  get pending(): number {
    return this.queue.length;
  }

  get running(): number {
    return this.active;
  }

  private canRun(task: SchedulerTask): boolean {
    if (this.active >= this.maxConcurrent) return false;
    if (!task.providerId) return true;
    return (this.activeByProvider.get(task.providerId) ?? 0) < task.maxConcurrent;
  }

  private takeNext(): SchedulerTask | null {
    let bestIndex = -1;
    for (let i = 0; i < this.queue.length; i += 1) {
      const task = this.queue[i]!;
      if (!this.canRun(task)) continue;
      if (bestIndex < 0) {
        bestIndex = i;
        continue;
      }
      const best = this.queue[bestIndex]!;
      const laneRank = (t: SchedulerTask): number => (t.lane === 'foreground' ? 0 : 1);
      if (
        laneRank(task) < laneRank(best) ||
        (laneRank(task) === laneRank(best) && task.priority > best.priority)
      ) {
        bestIndex = i;
      }
    }
    if (bestIndex < 0) return null;
    return this.queue.splice(bestIndex, 1)[0]!;
  }

  private pump(): void {
    if (this.queue.length === 0) return;
    let task = this.takeNext();
    while (task) {
      this.start(task);
      task = this.takeNext();
    }
  }

  private start(task: SchedulerTask): void {
    this.active += 1;
    if (task.providerId) {
      this.activeByProvider.set(task.providerId, (this.activeByProvider.get(task.providerId) ?? 0) + 1);
    }
    const finish = (): void => {
      this.active -= 1;
      if (task.providerId) {
        const next = (this.activeByProvider.get(task.providerId) ?? 1) - 1;
        if (next <= 0) this.activeByProvider.delete(task.providerId);
        else this.activeByProvider.set(task.providerId, next);
      }
      if (task.signal && task.onAbort) {
        task.signal.removeEventListener('abort', task.onAbort);
      }
      this.pump();
    };
    Promise.resolve()
      .then(() => task.fn())
      .then(
        (value) => {
          finish();
          task.resolve(value);
        },
        (err) => {
          finish();
          task.reject(err);
        },
      );
  }
}

export const defaultProviderScheduler = new ProviderScheduler();
