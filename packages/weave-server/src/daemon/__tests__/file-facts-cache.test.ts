import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileFactsCache } from '../file-facts-cache.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('FileFactsCache', () => {
  it('set 后经 flush 落盘，重启新实例读回；delete 同步移除', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'weave-facts-'));
    dirs.push(dir);
    const file = path.join(dir, 'file-facts.json');
    const first = new FileFactsCache(file, () => 1_000_000);
    first.set('agent:1', { sig: 'a', startedAt: '2026-01-01T00:00:00.000Z' });
    first.flush();

    const second = new FileFactsCache(file, () => 1_000_000);
    expect(second.get('agent:1')).toEqual({ sig: 'a', startedAt: '2026-01-01T00:00:00.000Z' });
    second.delete('agent:1');
    second.flush();
    expect(new FileFactsCache(file, () => 1_000_000).get('agent:1')).toBeUndefined();
  });

  it('超期条目载入时丢弃', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'weave-facts-'));
    dirs.push(dir);
    const file = path.join(dir, 'file-facts.json');
    const old = new FileFactsCache(file, () => 1_000);
    old.set('old', 1);
    old.flush();
    expect(new FileFactsCache(file, () => 1_000 + 31 * 86_400_000).get('old')).toBeUndefined();
  });
});
