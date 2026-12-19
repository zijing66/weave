import { describe, expect, it } from 'vitest';
import { createTranscriptStoreMcp, openTranscriptStore } from '../index.js';

describe('TranscriptStoreMcp', () => {
  it('exposes structured read tools', () => {
    const store = openTranscriptStore(':memory:');
    store.commitIngest({
      scopeId: 's1',
      sourceKey: 'a.jsonl',
      harness: 'test',
      fromOffset: 0,
      toOffset: 10,
      nextSeq: 3,
      facts: [
        { kind: 'narration', key: 'n1', bornSeq: 1, at: '2026-01-01T00:00:00.000Z', payload: { text: 'a' } },
        { kind: 'narration', key: 'n2', bornSeq: 2, at: '2026-01-01T00:00:01.000Z', payload: { text: 'b' } },
      ],
    });
    const mcp = createTranscriptStoreMcp(store);
    expect(mcp.listTools().map((t) => t.name)).toEqual([
      'transcript_snapshot',
      'transcript_query_facts',
      'transcript_list_sources',
      'transcript_stats',
    ]);

    const snapshot = mcp.callTool('transcript_snapshot', { scopeId: 's1' });
    expect(snapshot.isError).toBeUndefined();
    expect(snapshot.structuredContent).toEqual({
      snapshot: { scopeId: 's1', generation: 1, seq: 2 },
    });

    const query = mcp.callTool('transcript_query_facts', {
      scopeId: 's1',
      kinds: ['narration'],
      snapshot: 1,
    });
    expect(query.structuredContent.snapshot).toBe(1);
    expect(query.structuredContent.rows).toMatchObject([
      { scopeId: 's1', kind: 'narration', key: 'n1', bornSeq: 1, retiredSeq: null },
    ]);

    const sources = mcp.callTool('transcript_list_sources', { scopeId: 's1' });
    expect(sources.structuredContent.sources).toMatchObject([
      { scopeId: 's1', sourceKey: 'a.jsonl', harness: 'test', ingestedSeq: 2 },
    ]);

    const stats = mcp.callTool('transcript_stats', { scopeId: 's1' });
    expect(stats.structuredContent.stats).toEqual({ sources: 1, events: 0, facts: 2, retired: 0 });

    const bad = mcp.callTool('transcript_query_facts', { scopeId: 's1', orderBy: 'bad' });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent.error).toContain('orderBy');
    store.close();
  });
});
