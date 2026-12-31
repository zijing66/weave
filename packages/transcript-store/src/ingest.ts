import type { Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import type {
  EventDraft,
  FactDraft,
  IngestResult,
  RetireOp,
  SourceExpectation,
  SourceState,
  TranscriptStore,
} from './store.js';

export interface TranscriptLine {
  buf: Buffer;
  start: number;
  end: number;
}

export interface ProjectorOutput {
  events: EventDraft[];
  facts: FactDraft[];
  retire: RetireOp[];
}

export interface TranscriptProjector {
  readonly seq: number;
  feed(line: TranscriptLine, out: ProjectorOutput): void;
  serialize(): unknown;
  restore?(state: unknown): void;
}

export type TranscriptProjectorFactory = () => TranscriptProjector;

export interface IngestTranscriptOptions {
  scopeId: string;
  sourceKey: string;
  harness: string;
  filePath: string;
  factory: TranscriptProjectorFactory;
  chunkSize?: number;
  /** 每批提交的行数上限（分块提交让出事件循环，避免大转录把定时器饿死）。 */
  maxBatchLines?: number;
  signal?: AbortSignal;
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

export interface IngestTranscriptResult {
  source: SourceState;
  result: IngestResult;
  rebuilt: boolean;
  consumedBytes: number;
}

export function fileIdentityOf(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const CHECKPOINT_WINDOW = 64 * 1024;

async function readAt(fh: FileHandle, length: number, position: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

async function readPrefixAndTail(
  fh: FileHandle,
  offset: number,
): Promise<{ head: Buffer; tail: Buffer }> {
  const headLen = Math.min(offset, CHECKPOINT_WINDOW);
  const head = headLen > 0 ? await readAt(fh, headLen, 0) : Buffer.alloc(0);
  const tailStart = Math.max(0, offset - CHECKPOINT_WINDOW);
  const tailLen = offset - tailStart;
  const tail = tailLen > 0 ? await readAt(fh, tailLen, tailStart) : Buffer.alloc(0);
  return { head, tail };
}

async function checkpointHashOf(fh: FileHandle, offset: number): Promise<string> {
  const hash = createHash('sha256');
  hash.update(String(offset));
  if (offset > 0) {
    const { head, tail } = await readPrefixAndTail(fh, offset);
    hash.update(head);
    hash.update(tail);
  }
  return hash.digest('hex');
}

async function* readLinesFrom(
  fh: FileHandle,
  startOffset: number,
  size: number,
  chunkSize: number,
  signal?: AbortSignal,
): AsyncGenerator<TranscriptLine> {
  let pos = startOffset;
  let carry = Buffer.alloc(0);
  let carryStart = startOffset;
  while (pos < size) {
    throwIfAborted(signal);
    const want = Math.min(chunkSize, size - pos);
    const buf = Buffer.allocUnsafe(want);
    const { bytesRead } = await fh.read(buf, 0, want, pos);
    if (bytesRead <= 0) break;
    pos += bytesRead;
    const data = carry.length
      ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
      : buf.subarray(0, bytesRead);
    let lineStart = 0;
    for (;;) {
      const nl = data.indexOf(0x0a, lineStart);
      if (nl < 0) break;
      yield {
        buf: data.subarray(lineStart, nl),
        start: carryStart + lineStart,
        end: carryStart + nl + 1,
      };
      lineStart = nl + 1;
    }
    if (lineStart < data.length) {
      carry = Buffer.from(data.subarray(lineStart));
      carryStart += lineStart;
    } else {
      carry = Buffer.alloc(0);
      carryStart += data.length;
    }
    await yieldToLoop();
    throwIfAborted(signal);
  }
}

export async function ingestTranscriptFile(
  store: TranscriptStore,
  options: IngestTranscriptOptions,
): Promise<IngestTranscriptResult> {
  throwIfAborted(options.signal);
  const chunkSize = options.chunkSize ?? 1024 * 1024;
  const maxBatchLines = options.maxBatchLines ?? 10_000;
  const fh = await open(options.filePath, 'r');
  try {
    const stat = await fh.stat();
    const identity = fileIdentityOf(stat);
    const existing = store.getSource(options.scopeId, options.sourceKey);
    let expected: SourceExpectation = existing
      ? {
          present: true,
          sourceKey: existing.sourceKey,
          harness: existing.harness,
          generation: existing.generation,
          ingestedOffset: existing.ingestedOffset,
        }
      : { present: false };
    let rebuilt = !(
      existing &&
      existing.harness === options.harness &&
      existing.fileIdentity === identity &&
      stat.size >= existing.ingestedOffset
    );
    let projector = options.factory();
    let startOffset = 0;
    let generation = existing ? existing.generation + 1 : 1;

    if (!rebuilt && existing) {
      if (existing.ingestedOffset > 0) {
        const currentHash = await checkpointHashOf(fh, existing.ingestedOffset);
        if (existing.checkpointHash !== currentHash) {
          rebuilt = true;
          projector = options.factory();
        }
      }
    }

    if (!rebuilt && existing) {
      if (existing.projectorState !== null && existing.projectorState !== undefined) {
        if (projector.restore) {
          try {
            projector.restore(existing.projectorState);
          } catch {
            rebuilt = true;
            projector = options.factory();
          }
        } else {
          rebuilt = true;
          projector = options.factory();
        }
      } else if (existing.ingestedOffset > 0) {
        rebuilt = true;
        projector = options.factory();
      }
      if (!rebuilt) {
        startOffset = existing.ingestedOffset;
        generation = existing.generation;
      }
    }

    if (rebuilt) {
      startOffset = 0;
    }

    if (!rebuilt && existing && stat.size === startOffset) {
      if (existing.sourceMtimeMs !== stat.mtimeMs) {
        store.updateSourceMtime(options.scopeId, options.sourceKey, stat.mtimeMs);
        return {
          source: store.getSource(options.scopeId, options.sourceKey) ?? existing,
          result: { events: 0, facts: 0, retired: 0 },
          rebuilt: false,
          consumedBytes: 0,
        };
      }
      return {
        source: existing,
        result: { events: 0, facts: 0, retired: 0 },
        rebuilt: false,
        consumedBytes: 0,
      };
    }

    const events: EventDraft[] = [];
    const facts: FactDraft[] = [];
    const retire: RetireOp[] = [];
    const totals: IngestResult = { events: 0, facts: 0, retired: 0 };
    let batchFrom = startOffset;
    let batchTo = startOffset;
    let batchLines = 0;
    let resetPending = rebuilt;
    let committedAny = false;
    let stateCommitted = false;

    const flush = async (final: boolean): Promise<void> => {
      throwIfAborted(options.signal);
      const hasData =
        events.length > 0 || facts.length > 0 || retire.length > 0 || resetPending;
      if (!hasData && !final) return;
      if (!hasData && stateCommitted) return;
      const result = store.commitIngest({
        scopeId: options.scopeId,
        sourceKey: options.sourceKey,
        harness: options.harness,
        generation,
        fileIdentity: identity,
        fromOffset: batchFrom,
        toOffset: batchTo,
        nextSeq: projector.seq + 1,
        events,
        facts,
        retire,
        projectorState: final ? projector.serialize() : null,
        checkpointHash: final ? await checkpointHashOf(fh, batchTo) : null,
        sourceMtimeMs: stat.mtimeMs,
        reset: resetPending,
        expected,
      });
      totals.events += result.events;
      totals.facts += result.facts;
      totals.retired += result.retired;
      resetPending = false;
      committedAny = true;
      stateCommitted = final;
      batchFrom = batchTo;
      batchLines = 0;
      expected = {
        present: true,
        sourceKey: options.sourceKey,
        harness: options.harness,
        generation,
        ingestedOffset: batchTo,
      };
      events.length = 0;
      facts.length = 0;
      retire.length = 0;
      await yieldToLoop();
      throwIfAborted(options.signal);
    };

    for await (const line of readLinesFrom(fh, startOffset, stat.size, chunkSize, options.signal)) {
      projector.feed(line, { events, facts, retire });
      batchTo = line.end;
      batchLines += 1;
      if (batchLines >= maxBatchLines) await flush(false);
    }
    await flush(true);

    if (!committedAny) {
      return {
        source: existing!,
        result: totals,
        rebuilt: false,
        consumedBytes: 0,
      };
    }

    return {
      source: store.getSource(options.scopeId, options.sourceKey)!,
      result: totals,
      rebuilt,
      consumedBytes: batchTo - startOffset,
    };
  } finally {
    await fh.close();
  }
}
