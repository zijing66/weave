import assert from 'node:assert/strict';
import { openTranscriptStore, type EventDraft, type FactDraft, type RetireOp } from '../src/index.js';
import { ClaudePrototypeProjector } from './claude-prototype.js';

const lines = [
  '{"type":"user","isSidechain":false,"turnOrigin":"human","turnPosition":{"promptIndex":1,"turnIndex":1},"uuid":"u1","timestamp":"2026-01-01T00:00:00.000Z","message":{"content":"p1"}}',
  '{"type":"assistant","isSidechain":false,"message":{"content":[{"type":"text","text":"a1"}]},"uuid":"a1","timestamp":"2026-01-01T00:00:01.000Z"}',
  '{"type":"user","isSidechain":false,"turnOrigin":"human","turnPosition":{"promptIndex":2,"turnIndex":2},"uuid":"u2","timestamp":"2026-01-01T00:00:02.000Z","message":{"content":"p2"}}',
  '{"type":"assistant","isSidechain":false,"message":{"content":[{"type":"text","text":"a2"}]},"uuid":"a2","timestamp":"2026-01-01T00:00:03.000Z"}',
  '{"type":"system","subtype":"turn_duration","timestamp":"2026-01-01T00:00:04.000Z"}',
  '{"type":"user","isSidechain":false,"turnOrigin":"human","turnPosition":{"promptIndex":1,"turnIndex":1},"uuid":"u3","timestamp":"2026-01-01T00:00:05.000Z","message":{"content":"p1-new"}}',
];

const projector = new ClaudePrototypeProjector();
const events: EventDraft[] = [];
const facts: FactDraft[] = [];
const retire: RetireOp[] = [];
for (const raw of lines) {
  const buf = Buffer.from(raw);
  projector.feed({ buf, start: 0, end: buf.length + 1 }, { events, facts, retire });
}
const store = openTranscriptStore(':memory:');
store.commitIngest({
  scopeId: 's1',
  sourceKey: 'synthetic.jsonl',
  harness: 'claude',
  fromOffset: 0,
  toOffset: 1,
  nextSeq: projector.seq + 1,
  events,
  facts,
  retire,
});

const before = store.readFacts({ scopeId: 's1', kinds: ['narration', 'rewind_point'], snapshot: 5 });
const after = store.readFacts({ scopeId: 's1', kinds: ['narration', 'rewind_point'], snapshot: 6 });
const marks = store.readFacts({ scopeId: 's1', kinds: ['rewind_mark'], snapshot: 6 });
assert.deepEqual(
  before.map((r) => `${r.kind}:${r.key}`),
  ['rewind_point:u1', 'narration:a1', 'rewind_point:u2', 'narration:a2'],
);
assert.deepEqual(
  after.map((r) => `${r.kind}:${r.key}`),
  ['rewind_point:u3'],
);
assert.equal(marks.length, 1);
assert.equal((marks[0]?.payload as { boundaryAt?: string }).boundaryAt, '2026-01-01T00:00:00.000Z');
const all = store.readFacts({ scopeId: 's1', kinds: ['narration', 'rewind_point'], includeRetired: true });
assert.equal(all.filter((r) => r.retiredSeq !== null).length, 4);
store.close();
console.log('rewind snapshot check: ok');
