import { open } from 'node:fs/promises';
import type { EventDraft, FactDraft, RetireOp } from '../src/index.js';

export interface LineChunk {
  buf: Buffer;
  start: number;
  end: number;
}

export async function* readTranscriptLines(
  filePath: string,
  chunkSize = 1024 * 1024,
): AsyncGenerator<LineChunk> {
  const fh = await open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    let pos = 0;
    let carry = Buffer.alloc(0);
    let carryStart = 0;
    while (pos < size) {
      const want = Math.min(chunkSize, size - pos);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const data = carry.length
        ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
        : buf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const nl = data.indexOf(0x0a, start);
        if (nl < 0) break;
        yield { buf: data.subarray(start, nl), start: carryStart + start, end: carryStart + nl + 1 };
        start = nl + 1;
      }
      if (start < data.length) {
        carry = Buffer.from(data.subarray(start));
        carryStart += start;
      } else {
        carry = Buffer.alloc(0);
        carryStart += data.length;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (carry.length > 0) {
      yield { buf: carry, start: carryStart, end: carryStart + carry.length };
    }
  } finally {
    await fh.close();
  }
}

export interface ProjectorOutput {
  events: EventDraft[];
  facts: FactDraft[];
  retire: RetireOp[];
}

const N_TEXT = Buffer.from('"type":"text"');
const N_MCP = Buffer.from('"mcp__');
const N_TURN_ORIGIN = Buffer.from('"turnOrigin"');
const N_TURN_POS = Buffer.from('"turnPosition"');
const N_COMMAND = Buffer.from('<command-');
const N_LOCAL_STDOUT = Buffer.from('<local-command-stdout>');
const N_BASH = Buffer.from('<bash-');
const N_TOOL_RESULT = Buffer.from('"tool_result"');
const N_TOOL_USE_ID = Buffer.from('"tool_use_id":"');
const N_TURN_DURATION = Buffer.from('"turn_duration"');
const N_INTERRUPTED = Buffer.from('Request interrupted by user');

function topLevelKind(buf: Buffer): 'assistant' | 'user' | 'system' | 'other' {
  const prefix = buf.toString('utf8', 0, Math.min(buf.length, 1024));
  if (prefix.includes('"role":"assistant"') || prefix.includes('"type":"assistant"')) {
    return 'assistant';
  }
  if (prefix.includes('"type":"user"')) return 'user';
  if (prefix.includes('"type":"system"')) return 'system';
  return 'other';
}

function extractToolUseId(buf: Buffer): string | null {
  const idx = buf.indexOf(N_TOOL_USE_ID);
  if (idx < 0) return null;
  const start = idx + N_TOOL_USE_ID.length;
  const end = buf.indexOf(0x22, start);
  if (end < 0) return null;
  return buf.toString('utf8', start, end);
}

function splitMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const cut = rest.indexOf('__');
  if (cut <= 0) return null;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) };
}

function promptTextOf(entry: Record<string, unknown>): string {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) =>
      (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text) : '',
    )
    .join('');
}

function assistantTextOf(entry: Record<string, unknown>): {
  at: string | null;
  text: string;
  uuid?: string;
  tokens?: { in: number; out: number };
} | null {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        !!part &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('')
    .trim();
  if (!text) return null;
  const usage = (entry.message as { usage?: Record<string, unknown> } | undefined)?.usage;
  const num = (k: string): number =>
    usage && typeof usage[k] === 'number' && Number.isFinite(usage[k]) ? (usage[k] as number) : 0;
  const inTok =
    num('input_tokens') + num('cache_read_input_tokens') + num('cache_creation_input_tokens');
  const outTok = num('output_tokens');
  return {
    at: typeof entry.timestamp === 'string' ? entry.timestamp : null,
    text,
    ...(typeof entry.uuid === 'string' ? { uuid: entry.uuid } : {}),
    ...(inTok > 0 || outTok > 0 ? { tokens: { in: inTok, out: outTok } } : {}),
  };
}

interface Turn {
  at: string;
}

export class ClaudePrototypeProjector {
  seq = 0;
  private lastTurn: { promptIndex: number; turnIndex: number } | undefined;
  private turns: Array<Turn | null> = [];
  private prevP: number | null = null;
  private prevTi: number | null = null;
  private turnEnded = false;
  private calls = new Set<string>();
  private pendingCommand: { key: string } | null = null;

  feed(line: LineChunk, out: ProjectorOutput): void {
    const seq = ++this.seq;
    const buf = line.buf;
    out.events.push({ seq, offset: line.end, kind: 'line' });

    const kind = topLevelKind(buf);
    if (kind === 'other') return;

    if (kind === 'assistant') {
      const hasText = buf.includes(N_TEXT);
      const hasMcp = buf.includes(N_MCP);
      if (!hasText && !hasMcp) return;
      const entry = parseLine(buf);
      if (entry?.type !== 'assistant' || entry.isSidechain === true) return;
      if (hasText) {
        const seg = assistantTextOf(entry);
        if (seg) {
          out.facts.push({
            kind: 'narration',
            key: seg.uuid ?? `seq-${seq}`,
            bornSeq: seq,
            at: seg.at,
            payload: {
              text: seg.text,
              ...(this.lastTurn ? this.lastTurn : {}),
              ...(seg.tokens ? { tokens: seg.tokens } : {}),
            },
          });
        }
      }
      if (hasMcp) {
        const content = (entry.message as { content?: unknown } | undefined)?.content;
        if (Array.isArray(content)) {
          const at = typeof entry.timestamp === 'string' ? entry.timestamp : null;
          for (const raw of content) {
            const part = raw as { type?: unknown; name?: unknown; id?: unknown; input?: unknown };
            if (
              part.type !== 'tool_use' ||
              typeof part.name !== 'string' ||
              typeof part.id !== 'string'
            ) {
              continue;
            }
            const parsed = splitMcpToolName(part.name);
            if (!parsed) continue;
            this.calls.add(part.id);
            out.facts.push({
              kind: 'widget_call',
              key: part.id,
              bornSeq: seq,
              at,
              payload: {
                toolKey: part.name,
                server: parsed.server,
                tool: parsed.tool,
                input: part.input ?? null,
              },
            });
          }
        }
      }
      return;
    }

    if (kind === 'user') {
      if (buf.includes(N_TOOL_RESULT)) {
        const toolUseId = extractToolUseId(buf);
        if (!toolUseId || !this.calls.has(toolUseId)) return;
        const entry = parseLine(buf);
        const content = (entry?.message as { content?: unknown } | undefined)?.content;
        if (!Array.isArray(content)) return;
        const at = typeof entry?.timestamp === 'string' ? entry.timestamp : null;
        for (const raw of content) {
          const part = raw as {
            type?: unknown;
            tool_use_id?: unknown;
            is_error?: unknown;
            content?: unknown;
          };
          if (part.type !== 'tool_result' || part.tool_use_id !== toolUseId) continue;
          out.facts.push({
            kind: 'widget_result',
            key: toolUseId,
            bornSeq: seq,
            at,
            payload: {
              status: part.is_error === true ? 'error' : 'ok',
              output: typeof part.content === 'string' ? part.content.slice(0, 2000) : null,
            },
          });
        }
        return;
      }

      const hasTurnOrigin = buf.includes(N_TURN_ORIGIN);
      const hasTurnPos = buf.includes(N_TURN_POS);
      const hasCommand =
        buf.includes(N_COMMAND) || buf.includes(N_LOCAL_STDOUT) || buf.includes(N_BASH);
      if (!hasTurnOrigin && !hasTurnPos && !hasCommand) return;
      const entry = parseLine(buf);
      if (!entry) return;

      if (hasCommand) {
        this.handleCommand(entry, seq, out);
        return;
      }

      if (entry.type !== 'user' || entry.isSidechain === true) return;
      const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;
      if (entry.turnOrigin === 'human') {
        const tp = entry.turnPosition as { promptIndex?: unknown; turnIndex?: unknown } | undefined;
        const p = tp?.promptIndex;
        const ti = typeof tp?.turnIndex === 'number' ? tp.turnIndex : null;
        if (typeof p === 'number' && Number.isInteger(p) && p >= 1 && ts) {
          this.lastTurn = { promptIndex: p, turnIndex: ti ?? 0 };
          const uuid = typeof entry.uuid === 'string' ? entry.uuid : null;
          const key = uuid ?? `prompt-${seq}`;
          out.facts.push({
            kind: 'rewind_point',
            key,
            bornSeq: seq,
            at: ts,
            payload: { text: promptTextOf(entry), ...(uuid ? { uuid } : {}) },
          });
          const rewound =
            this.prevP !== null &&
            (p < this.prevP ||
              (p === this.prevP &&
                this.turnEnded &&
                (this.prevTi === null || ti === this.prevTi)));
          if (rewound && this.turns.length >= p) {
            const boundaryAt = this.turns[p - 1]?.at ?? null;
            out.facts.push({
              kind: 'rewind_mark',
              key: `mark-${seq}`,
              bornSeq: seq,
              at: ts,
              payload: { boundaryAt },
            });
            if (boundaryAt) {
              for (const retireKind of ['narration', 'rewind_point']) {
                out.retire.push({
                  kind: retireKind,
                  atFrom: boundaryAt,
                  atTo: ts,
                  retiredSeq: seq,
                });
              }
            }
            this.turns = this.turns.slice(0, p - 1);
          }
          const turn: Turn = { at: ts };
          if (this.turns.length === p - 1) this.turns.push(turn);
          else if (this.turns.length < p - 1) {
            this.turns = new Array<Turn | null>(p - 1).fill(null).concat(turn);
          }
          this.prevP = p;
          this.prevTi = ti;
          this.turnEnded = false;
        }
      } else if (
        typeof entry.turnOrigin === 'string' &&
        entry.turnOrigin !== 'human' &&
        typeof entry.promptId === 'string'
      ) {
        out.facts.push({
          kind: 'prompt_origin',
          key: entry.promptId,
          bornSeq: seq,
          at: ts,
          payload: { promptId: entry.promptId, origin: entry.turnOrigin },
        });
      }
      return;
    }

    // system
    if (
      buf.includes(N_COMMAND) ||
      buf.includes(N_LOCAL_STDOUT) ||
      buf.includes(N_BASH)
    ) {
      const entry = parseLine(buf);
      if (entry) this.handleCommand(entry, seq, out);
      return;
    }
    if (buf.includes(N_TURN_DURATION) || buf.includes(N_INTERRUPTED)) {
      this.turnEnded = true;
    }
  }

  private handleCommand(
    entry: Record<string, unknown>,
    seq: number,
    out: ProjectorOutput,
  ): void {
    const rec = entry as {
      type?: unknown;
      subtype?: unknown;
      timestamp?: unknown;
      content?: unknown;
      message?: { content?: unknown };
    };
    const content =
      typeof rec.message?.content === 'string'
        ? rec.message.content
        : rec.type === 'system' &&
            rec.subtype === 'local_command' &&
            typeof rec.content === 'string'
          ? rec.content
          : null;
    if (content === null) return;
    const at = typeof rec.timestamp === 'string' ? rec.timestamp : null;
    const name = /<command-name>([^<]*)<\/command-name>/.exec(content)?.[1]?.trim();
    if (name?.startsWith('/')) {
      const key = `cmd-${seq}`;
      this.pendingCommand = { key };
      out.facts.push({
        kind: 'command',
        key,
        bornSeq: seq,
        at,
        payload: { name: name.slice(1), args: '' },
      });
      return;
    }
    const bashInput = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(content)?.[1];
    if (bashInput !== undefined) {
      const key = `cmd-${seq}`;
      this.pendingCommand = { key };
      out.facts.push({
        kind: 'command',
        key,
        bornSeq: seq,
        at,
        payload: { name: bashInput.trim(), args: '', sigil: '!' },
      });
      return;
    }
    const localOut = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(content)?.[1];
    const bashOut =
      localOut ?? /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(content)?.[1] ?? '';
    if (this.pendingCommand) {
      out.facts.push({
        kind: 'command_output',
        key: this.pendingCommand.key,
        bornSeq: seq,
        at,
        payload: { output: bashOut.trim() },
      });
      this.pendingCommand = null;
    }
  }
}

function parseLine(buf: Buffer): Record<string, unknown> | null {
  try {
    return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}
