import type {
  TranscriptLine,
  TranscriptProjector,
  TranscriptProjectorOutput,
  TranscriptProjectorSurface,
} from '../driver.js';
import { capFields } from '../shared/json-cap.js';
import { assistantTextOf } from './narration.js';
import { recapOfEntry } from './recap.js';
import { promptOriginDigestOf } from './prompt-origins.js';
import { splitMcpToolName, widgetOfMcpMeta } from './widgets.js';
import { commandArgsOf, isLocalBuiltinCommand } from './commands.js';
import {
  createRewindState,
  noteRewindChainLineBuf,
  stepRewind,
  type RewindState,
} from './rewind.js';

const N_QUEUED = Buffer.from('"queued_command"');
const N_TURN_POS = Buffer.from('"turnPosition"');
const N_TURN_DUR = Buffer.from('"turn_duration"');
const N_INTERRUPTED = Buffer.from('Request interrupted by user');
const N_TYPE_ASSISTANT = Buffer.from('"type":"assistant"');
const N_ROLE_ASSISTANT = Buffer.from('"role":"assistant"');
const N_TYPE_USER = Buffer.from('"type":"user"');
const N_TYPE_SYSTEM = Buffer.from('"type":"system"');
const N_AWAY_SUMMARY = Buffer.from('"subtype":"away_summary"');
const N_TYPE_ATTACHMENT = Buffer.from('"type":"attachment"');
const N_TYPE_TEXT = Buffer.from('"type":"text"');
const N_TOOL_USE = Buffer.from('"tool_use"');
const N_TOOL_RESULT = Buffer.from('"tool_result"');
const N_TOOL_USE_ID = Buffer.from('"tool_use_id"');
const N_TOOL_USE_ID_Q = Buffer.from('"tool_use_id":"');
const N_MCP = Buffer.from('"mcp__');
const N_TURN_ORIGIN = Buffer.from('"turnOrigin"');
const N_COMMAND = Buffer.from('<command-');
const N_LOCAL_STDOUT = Buffer.from('<local-command-stdout>');
const N_BASH = Buffer.from('<bash-');

const COMMAND_NAME_RE = /<command-name>([^<]*)<\/command-name>/;
const BASH_INPUT_RE = /<bash-input>([\s\S]*?)<\/bash-input>/;
const LOCAL_STDOUT_RE = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/;
const BASH_STDOUT_RE = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/;
const BASH_STDERR_RE = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/;
const ANSI_RE = /\u001b\[[0-9;]*m/g;

interface PendingCommand {
  key: string;
  name: string;
  args: string;
  at: string;
  sigil?: '/' | '!';
  emitted: boolean;
}

interface ProjectorSnapshot {
  version: 3;
  seq: number;
  lastTurn: { promptIndex: number; turnIndex: number } | null;
  rewind: RewindState;
  pendingCommand: PendingCommand | null;
  calls: string[];
}

function parseLine(buf: Buffer): Record<string, unknown> | null {
  try {
    return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function anyQuotedIn(buf: Buffer, marker: Buffer, set: ReadonlySet<string>): boolean {
  let idx = buf.indexOf(marker);
  while (idx >= 0) {
    const start = idx + marker.length;
    const end = buf.indexOf(0x22, start);
    if (end < 0) return false;
    if (set.has(buf.toString('utf8', start, end))) return true;
    idx = buf.indexOf(marker, end + 1);
  }
  return false;
}

export class ClaudeTranscriptProjector implements TranscriptProjector {
  seq = 0;
  private lastTurn: { promptIndex: number; turnIndex: number } | undefined;
  private rewind: RewindState = createRewindState();
  private pendingCommand: PendingCommand | null = null;
  private calls = new Set<string>();

  feed(line: TranscriptLine, out: TranscriptProjectorOutput): void {
    const seq = ++this.seq;
    const buf = line.buf;
    out.events.push({ seq, offset: line.end, kind: 'line' });

    let parsed: Record<string, unknown> | null | undefined;
    const entryOf = (): Record<string, unknown> | null => {
      if (parsed === undefined) parsed = parseLine(buf);
      return parsed;
    };

    const prefix = buf.length > 1024 ? buf.subarray(0, 1024) : buf;
    const isAssistant = prefix.includes(N_ROLE_ASSISTANT) || prefix.includes(N_TYPE_ASSISTANT);
    const isUser = !isAssistant && prefix.includes(N_TYPE_USER);
    const isSystem = !isAssistant && !isUser && prefix.includes(N_TYPE_SYSTEM);
    const isAttachment = prefix.includes(N_TYPE_ATTACHMENT) || prefix.includes(N_QUEUED);
    const isToolResult = isUser && prefix.includes(N_TOOL_RESULT);

    let rewindRelevant = false;
    if (isAttachment) {
      rewindRelevant = prefix.includes(N_QUEUED);
    } else if (isUser && !isToolResult) {
      rewindRelevant = buf.includes(N_TURN_POS) || buf.includes(N_INTERRUPTED);
    } else if (isSystem) {
      rewindRelevant = buf.includes(N_TURN_DUR) || buf.includes(N_INTERRUPTED);
    }
    if (rewindRelevant) {
      const before = this.rewind.messages.slice();
      this.rewind.marks = [];
      stepRewind(this.rewind, buf.toString('utf8'));
      this.applyRewind(seq, before, out);
    } else {
      noteRewindChainLineBuf(this.rewind, buf);
    }

    if (buf.includes(N_TYPE_SYSTEM) && buf.includes(N_AWAY_SUMMARY)) {
      const entry = entryOf();
      if (entry) {
        const recap = recapOfEntry(entry);
        if (recap) {
          out.facts.push({
            kind: 'recap',
            key: recap.uuid ?? `recap-${seq}`,
            bornSeq: seq,
            at: recap.at,
            payload: { text: recap.text, ...(recap.uuid ? { uuid: recap.uuid } : {}) },
          });
        }
      }
    }

    if (isUser && !isToolResult && buf.includes(N_TURN_ORIGIN)) {
      const entry = entryOf();
      if (entry?.type === 'user') {
        if (entry.turnOrigin === 'human') {
          const tp = entry.turnPosition as
            | { promptIndex?: unknown; turnIndex?: unknown }
            | undefined;
          if (typeof tp?.promptIndex === 'number' && typeof tp?.turnIndex === 'number') {
            this.lastTurn = { promptIndex: tp.promptIndex, turnIndex: tp.turnIndex };
          }
        }
        if (entry.isSidechain !== true) {
          const promptId = str(entry.promptId);
          const origin = str(entry.turnOrigin);
          if (promptId && origin && origin !== 'human') {
            out.facts.push({
              kind: 'prompt_origin',
              key: promptId,
              bornSeq: seq,
              at: str(entry.timestamp),
              payload: { promptId, origin, promptDigest: promptOriginDigestOf(entry) },
            });
          }
        }
      }
    }

    if (isAssistant) {
      const hasText = buf.includes(N_TYPE_TEXT);
      const hasMcp = buf.includes(N_MCP);
      if (hasText || hasMcp) {
        const entry = entryOf();
        if (entry?.type === 'assistant' && entry.isSidechain !== true && hasText) {
          const seg = assistantTextOf(entry);
          if (seg) {
            const merged = this.lastTurn ? { ...seg, ...this.lastTurn } : seg;
            out.facts.push({
              kind: 'narration',
              key: merged.uuid ?? `seq-${seq}`,
              bornSeq: seq,
              at: merged.at,
              payload: {
                text: merged.text,
                ...(merged.uuid ? { uuid: merged.uuid } : {}),
                ...(merged.promptIndex !== undefined ? { promptIndex: merged.promptIndex } : {}),
                ...(merged.turnIndex !== undefined ? { turnIndex: merged.turnIndex } : {}),
                ...(merged.tokens ? { tokens: merged.tokens } : {}),
              },
            });
          }
        }
        if (hasMcp && buf.includes(N_TOOL_USE)) {
          const content = (entry?.message as { content?: unknown } | undefined)?.content;
          if (Array.isArray(content)) {
            const at = str(entry?.timestamp);
            for (const raw of content) {
              const part = raw as { type?: unknown; name?: unknown; id?: unknown; input?: unknown };
              if (part.type !== 'tool_use' || typeof part.name !== 'string' || typeof part.id !== 'string') {
                continue;
              }
              const split = splitMcpToolName(part.name);
              if (!split || this.calls.has(part.id)) continue;
              this.calls.add(part.id);
              const input = part.input && typeof part.input === 'object' ? part.input : {};
              out.facts.push({
                kind: 'widget_call',
                key: part.id,
                bornSeq: seq,
                at,
                payload: {
                  toolKey: part.name,
                  server: split.server,
                  tool: split.tool,
                  input: capFields(input),
                  widget: null,
                },
              });
            }
          }
        }
      }
    }

    if (isToolResult && prefix.includes(N_TOOL_USE_ID)) {
      if (anyQuotedIn(prefix, N_TOOL_USE_ID_Q, this.calls)) {
        const entry = entryOf();
        const content = (entry?.message as { content?: unknown } | undefined)?.content;
        if (Array.isArray(content)) {
          const at = str(entry?.timestamp);
          const widget = widgetOfMcpMeta((entry as { mcpMeta?: unknown } | null)?.mcpMeta);
          for (const raw of content) {
            const part = raw as {
              type?: unknown;
              tool_use_id?: unknown;
              is_error?: unknown;
              content?: unknown;
            };
            if (part.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
            if (!this.calls.has(part.tool_use_id)) continue;
            out.facts.push({
              kind: 'widget_result',
              key: part.tool_use_id,
              bornSeq: seq,
              at,
              payload: {
                status: part.is_error === true ? 'error' : 'ok',
                output: part.content === undefined ? null : capFields(part.content),
                widget,
              },
            });
          }
        }
      }
    }

    if (
      (isUser || isSystem) &&
      (buf.includes(N_COMMAND) || buf.includes(N_LOCAL_STDOUT) || buf.includes(N_BASH))
    ) {
      const entry = entryOf();
      if (entry) this.handleCommand(entry, seq, out);
    }
  }

  private applyRewind(seq: number, before: RewindState['messages'], out: TranscriptProjectorOutput): void {
    const state = this.rewind;
    const beforeSet = new Set(before);
    const afterSet = new Set(state.messages);
    const added = state.messages.filter((m) => !beforeSet.has(m));
    const removed = before.filter((m) => !afterSet.has(m));
    const marks = state.marks;
    state.marks = [];

    if (marks.length > 0) {
      for (const m of removed) {
        if (m.key) out.retire.push({ kind: 'rewind_point', key: m.key, retiredSeq: seq });
      }
      marks.forEach((mark, i) => {
        out.facts.push({
          kind: 'rewind_mark',
          key: `mark-${seq}-${i}`,
          bornSeq: seq,
          at: mark.at,
          payload: { boundaryAt: mark.boundaryAt },
        });
        if (mark.boundaryAt === null) {
          out.retire.push({ kind: 'narration', atTo: mark.at, retiredSeq: seq });
          out.retire.push({ kind: 'recap', atTo: mark.at, retiredSeq: seq });
        } else if (mark.boundaryAt < mark.at) {
          out.retire.push({
            kind: 'narration',
            atFrom: mark.boundaryAt,
            atTo: mark.at,
            retiredSeq: seq,
          });
          out.retire.push({
            kind: 'recap',
            atFrom: mark.boundaryAt,
            atTo: mark.at,
            retiredSeq: seq,
          });
        }
      });
    }

    for (const msg of added) {
      const key = msg.uuid ?? `prompt-${seq}`;
      msg.key = key;
      out.facts.push({
        kind: 'rewind_point',
        key,
        bornSeq: seq,
        at: msg.at,
        payload: { text: msg.text, ...(msg.uuid ? { uuid: msg.uuid } : {}) },
      });
      msg.text = '';
    }
  }

  private handleCommand(
    entry: Record<string, unknown>,
    seq: number,
    out: TranscriptProjectorOutput,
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
        : rec.type === 'system' && rec.subtype === 'local_command' && typeof rec.content === 'string'
          ? rec.content
          : null;
    if (content === null) return;
    const at = str(rec.timestamp) ?? '';

    const name = COMMAND_NAME_RE.exec(content)?.[1]?.trim();
    if (name?.startsWith('/')) {
      const bare = name.slice(1);
      const key = `cmd-${seq}`;
      const pending: PendingCommand = {
        key,
        name: bare,
        args: commandArgsOf(content),
        at,
        emitted: false,
      };
      this.pendingCommand = pending;
      if (isLocalBuiltinCommand(bare)) {
        out.facts.push({
          kind: 'command',
          key,
          bornSeq: seq,
          at: at || null,
          payload: { name: bare, args: pending.args, at },
        });
        pending.emitted = true;
      }
      return;
    }

    const bashInput = BASH_INPUT_RE.exec(content)?.[1];
    if (bashInput !== undefined) {
      this.pendingCommand = {
        key: `cmd-${seq}`,
        name: bashInput.trim(),
        args: '',
        at,
        sigil: '!',
        emitted: false,
      };
      return;
    }

    const localOut = LOCAL_STDOUT_RE.exec(content)?.[1];
    const bashOut = localOut ?? BASH_STDOUT_RE.exec(content)?.[1] ?? '';
    const pending = this.pendingCommand;
    if (pending === null) return;
    const stderr = BASH_STDERR_RE.exec(content)?.[1]?.trim() ?? '';
    const clean = bashOut.replace(ANSI_RE, '').trim();
    const merged = [clean, stderr ? `[stderr] ${stderr}` : ''].filter(Boolean).join('\n');

    if (!pending.emitted) {
      out.facts.push({
        kind: 'command',
        key: pending.key,
        bornSeq: seq,
        at: pending.at || null,
        payload: {
          name: pending.name,
          args: pending.args,
          at: pending.at,
          ...(pending.sigil ? { sigil: pending.sigil } : {}),
        },
      });
    }
    if (merged !== '') {
      out.facts.push({
        kind: 'command_output',
        key: pending.key,
        bornSeq: seq,
        at: at || null,
        payload: { output: merged },
      });
    }
    this.pendingCommand = null;
  }

  serialize(): unknown {
    const snapshot: ProjectorSnapshot = {
      version: 3,
      seq: this.seq,
      lastTurn: this.lastTurn ?? null,
      rewind: {
        ...this.rewind,
        turns: this.rewind.turns.map((t) => (t ? { ...t, text: '' } : null)),
        messages: this.rewind.messages.map((m) => ({ ...m, text: '' })),
        marks: [],
      },
      pendingCommand: this.pendingCommand,
      calls: [...this.calls],
    };
    return snapshot;
  }

  restore(state: unknown): void {
    if (!state || typeof state !== 'object') throw new Error('invalid transcript projector state');
    const s = state as Partial<ProjectorSnapshot>;
    if (s.version !== 3 || typeof s.seq !== 'number' || !s.rewind) {
      throw new Error('unsupported transcript projector state');
    }
    const r = s.rewind;
    if (
      !Array.isArray(r.turns) ||
      !Array.isArray(r.messages) ||
      !Array.isArray(r.chain) ||
      r.messages.some((m) => !m || typeof m.at !== 'string' || typeof m.key !== 'string')
    ) {
      throw new Error('invalid transcript projector rewind state');
    }
    this.seq = s.seq;
    this.lastTurn = s.lastTurn ?? undefined;
    this.rewind = {
      turns: r.turns,
      messages: r.messages,
      prevP: r.prevP ?? null,
      prevTi: r.prevTi ?? null,
      turnEnded: r.turnEnded === true,
      chain: r.chain,
      tailUuid: r.tailUuid ?? null,
      forkRewound: r.forkRewound === true,
      marks: [],
    };
    this.pendingCommand = s.pendingCommand ?? null;
    this.calls = new Set(Array.isArray(s.calls) ? s.calls.filter((c): c is string => typeof c === 'string') : []);
  }
}

export const CLAUDE_TRANSCRIPT_PROJECTOR: TranscriptProjectorSurface = {
  harness: 'claude',
  createProjector: () => new ClaudeTranscriptProjector(),
};
