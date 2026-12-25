import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { TranscriptProjectorOutput } from '../../driver.js';
import { ClaudeTranscriptProjector } from '../transcript-projector.js';
import { promptOriginDigestOf } from '../prompt-origins.js';

function out(): TranscriptProjectorOutput {
  return { events: [], facts: [], retire: [] };
}

function feed(projector: ClaudeTranscriptProjector, value: unknown, target: TranscriptProjectorOutput): void {
  const buf = Buffer.from(JSON.stringify(value));
  projector.feed({ buf, start: 0, end: buf.length + 1 }, target);
}

const humanPrompt = (uuid: string, at: string, promptIndex: number, text: string) => ({
  type: 'user',
  uuid,
  timestamp: at,
  turnOrigin: 'human',
  turnPosition: { promptIndex, turnIndex: 0 },
  message: { content: text },
});

const assistantText = (uuid: string, at: string, text: string) => ({
  type: 'assistant',
  uuid,
  timestamp: at,
  message: { content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } },
});

describe('ClaudeTranscriptProjector', () => {
  it('projects narration, rewind points, widgets, commands and prompt origins', () => {
    const p = new ClaudeTranscriptProjector();
    const o = out();
    feed(p, humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'hello'), o);
    feed(p, assistantText('a1', '2026-01-01T00:00:01.000Z', 'hi'), o);
    feed(
      p,
      {
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          content: [
            { type: 'tool_use', id: 'call1', name: 'mcp__srv__tool', input: { x: 1 } },
          ],
        },
      },
      o,
    );
    feed(
      p,
      {
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'call1', content: 'ok' }],
        },
      },
      o,
    );
    feed(
      p,
      {
        type: 'user',
        uuid: 'u3',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { content: '<command-name>/model</command-name><command-args>sonnet</command-args>' },
      },
      o,
    );
    feed(
      p,
      {
        type: 'user',
        uuid: 'u4',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { content: '<local-command-stdout>done</local-command-stdout>' },
      },
      o,
    );
    feed(
      p,
      {
        type: 'system',
        subtype: 'local_command',
        timestamp: '2026-01-01T00:00:06.000Z',
        content: '<command-name>/list-agents</command-name>',
      },
      o,
    );
    feed(
      p,
      {
        type: 'system',
        subtype: 'away_summary',
        uuid: 'r1',
        timestamp: '2026-01-01T00:00:06.500Z',
        content: '上一轮摘要 (turn off recaps in /config)',
      },
      o,
    );
    feed(
      p,
      {
        type: 'user',
        uuid: 'u5',
        timestamp: '2026-01-01T00:00:07.000Z',
        turnOrigin: 'scheduled',
        promptId: 'pid1',
        message: { content: 'scheduled' },
      },
      o,
    );

    const narration = o.facts.find((f) => f.kind === 'narration');
    expect(narration).toMatchObject({
      key: 'a1',
      at: '2026-01-01T00:00:01.000Z',
      payload: {
        text: 'hi',
        uuid: 'a1',
        promptIndex: 1,
        turnIndex: 0,
        tokens: { in: 10, out: 5 },
      },
    });
    expect(o.facts.find((f) => f.kind === 'rewind_point')).toMatchObject({
      key: 'p1',
      payload: { text: 'hello', uuid: 'p1' },
    });
    expect(o.facts.find((f) => f.kind === 'widget_call')).toMatchObject({
      key: 'call1',
      payload: { toolKey: 'mcp__srv__tool', server: 'srv', tool: 'tool', input: { x: 1 } },
    });
    expect(o.facts.find((f) => f.kind === 'widget_result')).toMatchObject({
      key: 'call1',
      payload: { status: 'ok', output: 'ok' },
    });
    expect(o.facts.filter((f) => f.kind === 'command').map((f) => f.payload)).toEqual([
      { name: 'model', args: 'sonnet', at: '2026-01-01T00:00:04.000Z' },
      { name: 'list-agents', args: '', at: '2026-01-01T00:00:06.000Z' },
    ]);
    expect(o.facts.find((f) => f.kind === 'command_output')).toMatchObject({
      payload: { output: 'done' },
    });
    expect(o.facts.find((f) => f.kind === 'recap')).toMatchObject({
      key: 'r1',
      at: '2026-01-01T00:00:06.500Z',
      payload: { text: '上一轮摘要', uuid: 'r1' },
    });
    expect(o.facts.find((f) => f.kind === 'prompt_origin')).toMatchObject({
      key: 'pid1',
      payload: { promptId: 'pid1', origin: 'scheduled' },
    });
  });

  it('records widget only when tool_result mcpMeta has ui resourceUri', () => {
    const p = new ClaudeTranscriptProjector();
    const o = out();
    feed(
      p,
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: {
          content: [
            { type: 'tool_use', id: 'c1', name: 'mcp__srv__with_ui', input: {} },
            { type: 'tool_use', id: 'c2', name: 'mcp__srv__no_ui', input: {} },
          ],
        },
      },
      o,
    );
    feed(
      p,
      {
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        mcpMeta: { _meta: { ui: { resourceUri: 'ui://srv/panel.html' } }, structuredContent: {} },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }],
        },
      },
      o,
    );
    feed(
      p,
      {
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:02.000Z',
        mcpMeta: { structuredContent: {} },
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'ok' }],
        },
      },
      o,
    );
    expect(o.facts.find((f) => f.kind === 'widget_result' && f.key === 'c1')?.payload).toMatchObject({
      widget: { resourceUri: 'ui://srv/panel.html', visibility: ['model', 'app'], displayMode: null },
    });
    expect(o.facts.find((f) => f.kind === 'widget_result' && f.key === 'c2')?.payload).toMatchObject({
      widget: null,
    });
  });

  it('retires narration and rewind points on rewind', () => {
    const p = new ClaudeTranscriptProjector();
    const o = out();
    feed(p, humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'), o);
    feed(p, assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer one'), o);
    feed(p, humanPrompt('p2', '2026-01-01T00:00:02.000Z', 2, 'two'), o);
    feed(p, assistantText('a2', '2026-01-01T00:00:03.000Z', 'answer two'), o);
    o.facts.length = 0;
    o.retire.length = 0;
    feed(p, humanPrompt('p3', '2026-01-01T00:00:04.000Z', 1, 'again'), o);

    expect(o.facts.find((f) => f.kind === 'rewind_mark')).toMatchObject({
      at: '2026-01-01T00:00:04.000Z',
      payload: { boundaryAt: '2026-01-01T00:00:00.000Z' },
    });
    expect(o.facts.find((f) => f.kind === 'rewind_point')).toMatchObject({
      key: 'p3',
      payload: { text: 'again' },
    });
    expect(o.retire).toEqual(
      expect.arrayContaining([
        { kind: 'rewind_point', key: 'p1', retiredSeq: 5 },
        { kind: 'rewind_point', key: 'p2', retiredSeq: 5 },
        {
          kind: 'narration',
          atFrom: '2026-01-01T00:00:00.000Z',
          atTo: '2026-01-01T00:00:04.000Z',
          retiredSeq: 5,
        },
      ]),
    );
  });

  it('retires recap on rewind', () => {
    const p = new ClaudeTranscriptProjector();
    const o = out();
    feed(p, humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'), o);
    feed(p, assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer one'), o);
    feed(
      p,
      {
        type: 'system',
        subtype: 'away_summary',
        uuid: 'r1',
        timestamp: '2026-01-01T00:00:01.500Z',
        content: '旧摘要 (turn off recaps in /config)',
      },
      o,
    );
    feed(p, humanPrompt('p2', '2026-01-01T00:00:02.000Z', 2, 'two'), o);
    o.facts.length = 0;
    o.retire.length = 0;
    feed(p, humanPrompt('p3', '2026-01-01T00:00:03.000Z', 1, 'again'), o);
    expect(o.retire).toEqual(
      expect.arrayContaining([
        {
          kind: 'recap',
          atFrom: '2026-01-01T00:00:00.000Z',
          atTo: '2026-01-01T00:00:03.000Z',
          retiredSeq: 5,
        },
      ]),
    );
  });

  it('serializes and restores projector state', () => {
    const p = new ClaudeTranscriptProjector();
    const first = out();
    feed(p, humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'), first);
    feed(p, assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer'), first);
    const state = p.serialize();

    const restored = new ClaudeTranscriptProjector();
    restored.restore(state);
    const second = out();
    feed(restored, humanPrompt('p2', '2026-01-01T00:00:02.000Z', 2, 'two'), second);
    feed(restored, assistantText('a2', '2026-01-01T00:00:03.000Z', 'answer two'), second);
    expect(restored.seq).toBe(4);
    expect(second.facts.find((f) => f.kind === 'rewind_point')).toMatchObject({ key: 'p2' });
    expect(second.facts.find((f) => f.kind === 'narration')).toMatchObject({
      key: 'a2',
      payload: { promptIndex: 2, turnIndex: 0 },
    });
  });
});

describe('promptOriginDigestOf', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');

  it('普通正文直接取 sha256；跨会话消息剥掉外围说明头尾后取信封本体', () => {
    expect(promptOriginDigestOf({ message: { content: 'scheduled' } })).toBe(sha('scheduled'));
    const raw = '<cross-session-message from="uds:x">hi</cross-session-message>';
    expect(
      promptOriginDigestOf({
        message: {
          content: `[Image #1]Another Claude session sent a message:\n${raw}\n\nThis came from another Claude session`,
        },
      }),
    ).toBe(sha(raw));
  });
});
