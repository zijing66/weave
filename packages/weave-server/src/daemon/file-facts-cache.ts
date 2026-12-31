import type { ActivityFactsCache } from '@weavecode/harness';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';

interface CacheEntry {
  at: number;
  v: unknown;
}

const MAX_ENTRIES = 20_000;
const MAX_AGE_MS = 30 * 86_400_000;
const FLUSH_DEBOUNCE_MS = 400;

export class FileFactsCache implements ActivityFactsCache {
  private readonly entries = new Map<string, CacheEntry>();
  private timer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    const loaded = readJsonLedger<Record<string, CacheEntry>>(file);
    if (loaded && typeof loaded === 'object') {
      const cutoff = this.now() - MAX_AGE_MS;
      for (const [key, entry] of Object.entries(loaded)) {
        if (entry && typeof entry === 'object' && typeof entry.at === 'number' && entry.at >= cutoff) {
          this.entries.set(key, entry);
        }
      }
      this.trim();
    }
  }

  get(key: string): unknown {
    return this.entries.get(key)?.v;
  }

  set(key: string, value: unknown): void {
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), v: value });
    this.trim();
    this.scheduleFlush();
  }

  delete(key: string): void {
    if (this.entries.delete(key)) this.scheduleFlush();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;
    writeJsonLedger(this.file, Object.fromEntries(this.entries));
  }

  private trim(): void {
    if (this.entries.size <= MAX_ENTRIES) return;
    const keys = [...this.entries.keys()];
    for (let i = 0; i < keys.length - MAX_ENTRIES; i++) this.entries.delete(keys[i]!);
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_DEBOUNCE_MS);
    this.timer.unref?.();
  }
}
