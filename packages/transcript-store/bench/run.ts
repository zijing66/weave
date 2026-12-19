import { rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openTranscriptStore, type EventDraft, type FactDraft, type RetireOp } from '../src/index.js';
import { ClaudePrototypeProjector, readTranscriptLines } from './claude-prototype.js';

const transcriptPath = process.argv[2];
if (!transcriptPath) {
  console.error('usage: tsx bench/run.ts <transcript.jsonl> [dbPath]');
  process.exit(1);
}
const dbPath =
  process.argv[3] ?? path.join(os.tmpdir(), `transcript-store-bench-${process.pid}.sqlite`);
for (const suffix of ['', '-wal', '-shm']) {
  try {
    rmSync(dbPath + suffix);
  } catch {
    /* ignore */
  }
}

const fileStat = statSync(transcriptPath);
const scopeId = 'bench-session';
const sourceKey = transcriptPath;
const projector = new ClaudePrototypeProjector();
const events: EventDraft[] = [];
const facts: FactDraft[] = [];
const retire: RetireOp[] = [];

let maxTimerLag = 0;
let lastTick = performance.now();
const timer = setInterval(() => {
  const now = performance.now();
  maxTimerLag = Math.max(maxTimerLag, now - lastTick - 10);
  lastTick = now;
}, 10);

const store = openTranscriptStore(dbPath);
const t0 = performance.now();
for await (const line of readTranscriptLines(transcriptPath)) {
  projector.feed(line, { events, facts, retire });
}
const tParse = performance.now();
const ingestResult = store.commitIngest({
  scopeId,
  sourceKey,
  harness: 'claude',
  fileIdentity: `${fileStat.size}:${fileStat.mtimeMs}`,
  fromOffset: 0,
  toOffset: fileStat.size,
  nextSeq: projector.seq + 1,
  events,
  facts,
  retire,
});
const t1 = performance.now();
clearInterval(timer);

const query = (label: string, kinds: string[], snapshot?: number) => {
  const start = performance.now();
  const rows = store.readFacts({ scopeId, kinds, snapshot });
  return { label, ms: Number((performance.now() - start).toFixed(2)), rows: rows.length };
};

const snapshot = store.getSnapshot(scopeId);
const queryTimes = [
  query('narration', ['narration']),
  query('rewind_point', ['rewind_point']),
  query('rewind_mark', ['rewind_mark']),
  query('command+output', ['command', 'command_output']),
  query('widget_call+result', ['widget_call', 'widget_result']),
  query('prompt_origin', ['prompt_origin']),
  query('narration@mid', ['narration'], Math.floor(snapshot.seq / 2)),
];
store.close();

const tReopen = performance.now();
const store2 = openTranscriptStore(dbPath);
const reopenQuery = (() => {
  const start = performance.now();
  const rows = store2.readFacts({ scopeId, kinds: ['narration'] });
  return { ms: Number((performance.now() - start).toFixed(2)), rows: rows.length };
})();
const tReopenEnd = performance.now();
store2.close();

let dbBytes = 0;
try {
  dbBytes = statSync(dbPath).size;
} catch {
  /* ignore */
}

for (const suffix of ['', '-wal', '-shm']) {
  try {
    rmSync(dbPath + suffix);
  } catch {
    /* ignore */
  }
}

console.log(
  JSON.stringify(
    {
      transcript: {
        path: transcriptPath,
        sizeMB: Number((fileStat.size / 1048576).toFixed(1)),
        lines: projector.seq,
      },
      ingest: {
        parseMs: Number((tParse - t0).toFixed(0)),
        totalMs: Number((t1 - t0).toFixed(0)),
        events: ingestResult.events,
        facts: ingestResult.facts,
        retired: ingestResult.retired,
        maxTimerLagMs: Number(maxTimerLag.toFixed(1)),
      },
      snapshot,
      queryTimes,
      reopen: {
        openAndQueryMs: Number((tReopenEnd - tReopen).toFixed(0)),
        queryMs: reopenQuery.ms,
        rows: reopenQuery.rows,
      },
      dbMB: Number((dbBytes / 1048576).toFixed(2)),
    },
    null,
    2,
  ),
);
