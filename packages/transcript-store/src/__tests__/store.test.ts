import { describe, expect, it } from 'vitest';
import { IngestConflictError, SnapshotMismatchError, openTranscriptStore, type FactDraft } from '../index.js';

function fact(kind: string, key: string, bornSeq: number, at: string, payload?: unknown): FactDraft {
  return { kind, key, bornSeq, at, payload };
}

describe('TranscriptStore', () => {
  it('commits facts and reads them at a snapshot', () => {
    const store = openTranscriptStore(':memory:');
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 100,
      nextSeq: 4,
      facts: [
        fact('narration', 'n1', 1, '2026-01-01T00:00:00.000Z', { text: 'one' }),
        fact('narration', 'n2', 2, '2026-01-01T00:00:01.000Z', { text: 'two' }),
        fact('narration', 'n3', 3, '2026-01-01T00:00:02.000Z', { text: 'three' }),
      ],
    });

    expect(store.getSource('s1', 'a.jsonl')?.ingestedSeq).toBe(3);
    expect(store.getSnapshot('s1')).toEqual({ scopeId: 's1', generation: 1, seq: 3 });
    expect(store.readFacts({ scopeId: 's1', kinds: ['narration'], snapshot: 2 }).map((r) => r.key)).toEqual([
      'n1',
      'n2',
    ]);
    expect(store.readFacts({ scopeId: 's1', kinds: ['narration'] })).toHaveLength(3);
    store.close();
  });

  it('retires facts without deleting history and supports as-of reads', () => {
    const store = openTranscriptStore(':memory:');
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 100,
      nextSeq: 4,
      facts: [
        fact('message', 'm1', 1, '2026-01-01T00:00:00.000Z', { text: 'p1' }),
        fact('message', 'm2', 2, '2026-01-01T00:00:01.000Z', { text: 'p2' }),
      ],
    });
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 100,
      toOffset: 200,
      nextSeq: 6,
      facts: [fact('message', 'm3', 5, '2026-01-01T00:00:05.000Z', { text: 'p2-new' })],
      retire: [{ kind: 'message', atFrom: '2026-01-01T00:00:01.000Z', atTo: '2026-01-01T00:00:05.000Z', retiredSeq: 4 }],
    });

    expect(store.readFacts({ scopeId: 's1', kinds: ['message'], snapshot: 3 }).map((r) => r.key)).toEqual([
      'm1',
      'm2',
    ]);
    expect(store.readFacts({ scopeId: 's1', kinds: ['message'], snapshot: 5 }).map((r) => r.key)).toEqual([
      'm1',
      'm3',
    ]);
    const all = store.readFacts({ scopeId: 's1', kinds: ['message'], includeRetired: true });
    expect(all.map((r) => [r.key, r.retiredSeq])).toEqual([
      ['m1', null],
      ['m2', 4],
      ['m3', null],
    ]);
    store.close();
  });

  it('keeps widget call/result as separate facts for as-of reads', () => {
    const store = openTranscriptStore(':memory:');
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 100,
      nextSeq: 3,
      facts: [
        fact('widget_call', 'call-1', 1, '2026-01-01T00:00:00.000Z', { tool: 'mcp__x__y' }),
        fact('widget_result', 'call-1', 2, '2026-01-01T00:00:01.000Z', { status: 'ok' }),
      ],
    });
    expect(store.readFacts({ scopeId: 's1', kinds: ['widget_call', 'widget_result'], snapshot: 1 }).map((r) => r.kind)).toEqual([
      'widget_call',
    ]);
    expect(store.readFacts({ scopeId: 's1', kinds: ['widget_call', 'widget_result'], snapshot: 2 }).map((r) => r.kind)).toEqual([
      'widget_call',
      'widget_result',
    ]);
    store.close();
  });

  it('updates source checkpoints and deletes a scope', () => {
    const store = openTranscriptStore(':memory:');
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 10,
      nextSeq: 2,
      facts: [fact('x', 'k1', 1, '2026-01-01T00:00:00.000Z')],
    });
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 10,
      toOffset: 20,
      nextSeq: 3,
      facts: [fact('x', 'k2', 2, '2026-01-01T00:00:01.000Z')],
    });
    expect(store.getSource('s1', 'a.jsonl')).toMatchObject({
      ingestedOffset: 20,
      ingestedSeq: 2,
    });
    expect(store.stats()).toEqual({ sources: 1, events: 0, facts: 2, retired: 0 });
    store.deleteScope('s1');
    expect(store.getSource('s1', 'a.jsonl')).toBeNull();
    expect(store.readFacts({ scopeId: 's1' })).toEqual([]);
    store.close();
  });

  it('prunes facts before a cutoff while keeping the source cursor', () => {
    const store = openTranscriptStore(':memory:');
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 100,
      nextSeq: 4,
      events: [
        { seq: 1, offset: 10, kind: 'line' },
        { seq: 2, offset: 20, kind: 'line' },
        { seq: 3, offset: 30, kind: 'line' },
      ],
      facts: [
        fact('narration', 'old', 1, '2026-01-01T00:00:00.000Z', { text: 'old' }),
        fact('narration', 'new', 2, '2026-01-10T00:00:00.000Z', { text: 'new' }),
      ],
    });
    expect(store.pruneBefore('2026-01-05T00:00:00.000Z')).toEqual({ facts: 1, events: 1 });
    expect(store.readFacts({ scopeId: 's1', kinds: ['narration'] }).map((r) => r.key)).toEqual([
      'new',
    ]);
    expect(store.getSource('s1', 'a.jsonl')?.ingestedOffset).toBe(100);
    expect(store.stats()).toEqual({ sources: 1, events: 2, facts: 1, retired: 0 });
    store.close();
  });

  it('rejects stale ingest expectations and mismatched snapshot generations', () => {
    const store = openTranscriptStore(':memory:');
    const initial = {
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 10,
      nextSeq: 2,
      facts: [fact('x', 'k1', 1, '2026-01-01T00:00:00.000Z')],
      expected: { present: false as const },
    };
    store.commitIngest(initial);
    store.commitIngest({
      ...initial,
      fromOffset: 10,
      toOffset: 20,
      nextSeq: 3,
      facts: [fact('x', 'k2', 2, '2026-01-01T00:00:01.000Z')],
      expected: { present: true, sourceKey: 'a.jsonl', harness: 'test', generation: 1, ingestedOffset: 10 },
    });
    expect(() =>
      store.commitIngest({
        ...initial,
        fromOffset: 10,
        toOffset: 30,
        nextSeq: 4,
        facts: [fact('x', 'k3', 3, '2026-01-01T00:00:02.000Z')],
        expected: { present: true, sourceKey: 'a.jsonl', harness: 'test', generation: 1, ingestedOffset: 10 },
      }),
    ).toThrow(IngestConflictError);
    expect(() => store.readFacts({ scopeId: 's1', kinds: ['x'], generation: 99 })).toThrow(
      SnapshotMismatchError,
    );
    expect(store.readFacts({ scopeId: 's1', kinds: ['x'], generation: 1 }).map((r) => r.key)).toEqual([
      'k1',
      'k2',
    ]);
    store.close();
  });
});

