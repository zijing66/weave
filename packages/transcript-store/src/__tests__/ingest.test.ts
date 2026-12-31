import { appendFileSync, mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ingestTranscriptFile,
  openTranscriptStore,
  type ProjectorOutput,
  type TranscriptLine,
  type TranscriptProjector,
} from '../index.js';

class TestProjector implements TranscriptProjector {
  seq = 0;
  total = 0;

  feed(line: TranscriptLine, out: ProjectorOutput): void {
    this.seq += 1;
    this.total += 1;
    const entry = JSON.parse(line.buf.toString('utf8')) as { v: string; at?: string };
    out.facts.push({
      kind: 'item',
      key: `k${this.seq}`,
      bornSeq: this.seq,
      at: entry.at ?? null,
      payload: { v: entry.v, total: this.total },
    });
  }

  serialize(): unknown {
    return { seq: this.seq, total: this.total };
  }

  restore(state: unknown): void {
    const s = state as { seq: number; total: number };
    this.seq = s.seq;
    this.total = s.total;
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'transcript-store-test-'));
  dirs.push(dir);
  return path.join(dir, name);
}

const line = (v: string, at: string): string => `${JSON.stringify({ v, at })}\n`;

describe('ingestTranscriptFile', () => {
  it('backfills sourceMtimeMs when an unchanged source has null mtime', async () => {
    const file = tempFile('mtime.jsonl');
    const store = openTranscriptStore(':memory:');
    writeFileSync(file, line('a', '2026-01-01T00:00:00.000Z'));
    await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'mtime.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    store.updateSourceMtime('s1', 'mtime.jsonl', 1);
    const again = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'mtime.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    expect(again.consumedBytes).toBe(0);
    expect(again.source.sourceMtimeMs).toBe(statSync(file).mtimeMs);
    store.close();
  });

  it('ingests incrementally and restores projector state', async () => {
    const file = tempFile('a.jsonl');
    const store = openTranscriptStore(':memory:');
    writeFileSync(file, line('a', '2026-01-01T00:00:00.000Z') + line('b', '2026-01-01T00:00:01.000Z'));
    const first = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
      chunkSize: 8,
    });
    expect(first.rebuilt).toBe(true);
    expect(first.source.generation).toBe(1);
    expect(first.source.ingestedSeq).toBe(2);
    expect(first.result.facts).toBe(2);

    appendFileSync(file, line('c', '2026-01-01T00:00:02.000Z'));
    const second = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    expect(second.rebuilt).toBe(false);
    expect(second.source.generation).toBe(1);
    expect(second.source.ingestedSeq).toBe(3);
    expect(second.result.facts).toBe(1);
    const rows = store.readFacts({ scopeId: 's1', kinds: ['item'] });
    expect(rows.map((r) => [r.key, (r.payload as { v: string }).v, (r.payload as { total: number }).total])).toEqual([
      ['k1', 'a', 1],
      ['k2', 'b', 2],
      ['k3', 'c', 3],
    ]);
    store.close();
  });

  it('commits in batches and still resumes incrementally', async () => {
    const file = tempFile('a.jsonl');
    const store = openTranscriptStore(':memory:');
    writeFileSync(
      file,
      line('a', '2026-01-01T00:00:00.000Z') +
        line('b', '2026-01-01T00:00:01.000Z') +
        line('c', '2026-01-01T00:00:02.000Z'),
    );
    const first = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
      maxBatchLines: 1,
    });
    expect(first.source.ingestedSeq).toBe(3);
    expect(first.source.projectorState).toEqual({ seq: 3, total: 3 });

    appendFileSync(file, line('d', '2026-01-01T00:00:03.000Z'));
    const second = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
      maxBatchLines: 1,
    });
    expect(second.rebuilt).toBe(false);
    expect(second.source.generation).toBe(1);
    expect(second.source.ingestedSeq).toBe(4);
    expect(store.readFacts({ scopeId: 's1', kinds: ['item'] }).map((r) => (r.payload as { v: string }).v)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
    store.close();
  });

  it('leaves a trailing partial line for the next ingest', async () => {
    const file = tempFile('a.jsonl');
    const store = openTranscriptStore(':memory:');
    writeFileSync(file, line('a', '2026-01-01T00:00:00.000Z'));
    await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    const before = store.getSource('s1', 'a.jsonl')!;
    appendFileSync(file, '{"v":"b"');
    const partial = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    expect(partial.rebuilt).toBe(false);
    expect(partial.consumedBytes).toBe(0);
    expect(partial.source.ingestedOffset).toBe(before.ingestedOffset);

    appendFileSync(file, ',"at":"2026-01-01T00:00:01.000Z"}\n');
    const rest = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    expect(rest.rebuilt).toBe(false);
    expect(rest.source.ingestedSeq).toBe(2);
    expect(store.readFacts({ scopeId: 's1', kinds: ['item'] })).toHaveLength(2);
    store.close();
  });

  it('rebuilds when the file is truncated or replaced', async () => {
    const file = tempFile('a.jsonl');
    const store = openTranscriptStore(':memory:');
    writeFileSync(file, line('a', '2026-01-01T00:00:00.000Z') + line('b', '2026-01-01T00:00:01.000Z'));
    await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });

    writeFileSync(file, line('x', '2026-01-02T00:00:00.000Z'));
    const truncated = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    expect(truncated.rebuilt).toBe(true);
    expect(truncated.source.generation).toBe(2);
    expect(store.readFacts({ scopeId: 's1', kinds: ['item'] }).map((r) => (r.payload as { v: string }).v)).toEqual(['x']);

    writeFileSync(
      file,
      line('p', '2026-01-03T00:00:00.000Z') +
        line('q', '2026-01-03T00:00:01.000Z') +
        line('r', '2026-01-03T00:00:02.000Z'),
    );
    const replaced = await ingestTranscriptFile(store, {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      filePath: file,
      factory: () => new TestProjector(),
    });
    expect(replaced.rebuilt).toBe(true);
    expect(replaced.source.generation).toBe(3);
    expect(store.readFacts({ scopeId: 's1', kinds: ['item'] }).map((r) => (r.payload as { v: string }).v)).toEqual([
      'p',
      'q',
      'r',
    ]);
    store.close();
  });
});
