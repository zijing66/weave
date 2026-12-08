import { describe, expect, it } from 'vitest';
import { scanWidgetCalls, type WidgetScanShapes } from './widget-scan.js';

async function* linesOf(lines: string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

const passthrough: WidgetScanShapes = {
  lineProbe: () => true,
  callOf(line) {
    const call = JSON.parse(line) as { id?: string };
    if (!call.id) return null;
    return {
      callId: call.id,
      at: null,
      toolKey: 'srv/tool',
      server: 'srv',
      tool: 'tool',
      input: call,
      widget: null,
    };
  },
};

describe('scanWidgetCalls', () => {
  it('按时间序产出候选调用并对 input 过 capFields', async () => {
    const long = 'x'.repeat(5000);
    const rows = await scanWidgetCalls(linesOf([JSON.stringify({ id: 'a' }), JSON.stringify({ id: 'b' })]), {
      ...passthrough,
      callOf(line) {
        const base = passthrough.callOf(line);
        return base ? { ...base, input: { text: long } } : null;
      },
    });
    expect(rows?.map((r) => r.callId)).toEqual(['a', 'b']);
    expect((rows?.[0].input as { text: string }).text.length).toBeLessThan(5000);
  });

  it('同 callId 重放去重（先到者胜）', async () => {
    const rows = await scanWidgetCalls(
      linesOf([JSON.stringify({ id: 'a', v: 1 }), JSON.stringify({ id: 'a', v: 2 })]),
      passthrough,
    );
    expect(rows).toHaveLength(1);
    expect((rows?.[0].input as { v: number }).v).toBe(1);
  });

  it('resultOf 把结果按 callId 并进已有条目', async () => {
    const rows = await scanWidgetCalls(linesOf([JSON.stringify({ id: 'a' }), JSON.stringify({ done: 'a' })]), {
      ...passthrough,
      resultOf(line, calls) {
        const done = JSON.parse(line) as { done?: string };
        const target = done.done ? calls.get(done.done) : undefined;
        if (target) target.status = 'ok';
      },
    });
    expect(rows?.[0].status).toBe('ok');
  });

  it('半路出错不交半份', async () => {
    async function* broken(): AsyncIterable<string> {
      yield JSON.stringify({ id: 'a' });
      throw new Error('read failed');
    }
    expect(await scanWidgetCalls(broken(), passthrough)).toBeNull();
  });

  it('lineProbe 不命中的行不 parse', async () => {
    const rows = await scanWidgetCalls(linesOf(['garbage line', '{"id":"a"}']), {
      ...passthrough,
      lineProbe: (line) => line.includes('"id"'),
    });
    expect(rows).toHaveLength(1);
  });
});
