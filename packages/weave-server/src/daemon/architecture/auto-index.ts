export interface AutoIndexConfig {
  enabled: boolean;
  delayMs: number;
}

interface PendingBatch {
  timer: ReturnType<typeof setTimeout> | null;
  files: Set<string>;
  firstAt: number;
}

const MAX_BATCH_FILES = 5000;
const MAX_WAIT_FACTOR = 5;
const MIN_MAX_WAIT_MS = 10_000;
const MIN_DELAY_MS = 200;
const MAX_DELAY_MS = 300_000;

function delayOf(config: AutoIndexConfig): number {
  return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.floor(config.delayMs) || 0));
}

/**
 * 事件驱动的架构增量索引延迟器：合并一批文件变更，静默期到点后只触发一次
 * 增量重建；持续编辑超过 maxWait 也强制落一次，避免饿死。忙于重建时返回
 * false 由调度器保留批次稍后重试。
 */
export class ArchitectureAutoIndexScheduler {
  private readonly batches = new Map<number, PendingBatch>();
  private closed = false;

  constructor(
    private readonly opts: {
      config: () => AutoIndexConfig;
      onFlush: (projectId: number, changedFiles: string[]) => boolean;
    },
  ) {}

  record(projectId: number, filePath: string): void {
    if (this.closed) return;
    const config = this.opts.config();
    if (!config.enabled) return;
    const delayMs = delayOf(config);
    const batch = this.batches.get(projectId) ?? { timer: null, files: new Set<string>(), firstAt: Date.now() };
    if (batch.files.size < MAX_BATCH_FILES) batch.files.add(filePath);
    if (batch.timer) clearTimeout(batch.timer);
    const maxWaitMs = Math.max(delayMs * MAX_WAIT_FACTOR, MIN_MAX_WAIT_MS);
    const remaining = maxWaitMs - (Date.now() - batch.firstAt);
    const wait = Math.max(50, Math.min(delayMs, remaining));
    batch.timer = setTimeout(() => this.flush(projectId), wait);
    batch.timer.unref?.();
    this.batches.set(projectId, batch);
  }

  private flush(projectId: number): void {
    const batch = this.batches.get(projectId);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    this.batches.delete(projectId);
    if (this.closed) return;
    const files = [...batch.files];
    let accepted = true;
    try {
      accepted = this.opts.onFlush(projectId, files);
    } catch {
      accepted = true;
    }
    if (!accepted) {
      const delayMs = delayOf(this.opts.config());
      const retry: PendingBatch = { timer: null, files: new Set(files), firstAt: Date.now() };
      retry.timer = setTimeout(() => this.flush(projectId), delayMs);
      retry.timer.unref?.();
      this.batches.set(projectId, retry);
    }
  }

  cancel(projectId: number): void {
    const batch = this.batches.get(projectId);
    if (batch?.timer) clearTimeout(batch.timer);
    this.batches.delete(projectId);
  }

  close(): void {
    this.closed = true;
    for (const batch of this.batches.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    this.batches.clear();
  }
}
