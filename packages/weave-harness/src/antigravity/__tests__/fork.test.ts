import { describe, expect, it, vi } from 'vitest';
import { createAgyForkExtract } from '../fork.js';

/**
 * antigravity fork 提取面的 ACP JSON-RPC 状态机：真实 agy 不起——spawn 注入 fake。
 * 预期节拍：initialize → session/load（fork 的前置，1.5.24 实测不 load 则 prompt
 * 静默）→ session/fork → onForkId → session/prompt → agent_message_chunk 累积
 * （别的 sessionId 不混入）→ id=4 回执收尾。
 */

interface ScriptedWrite {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

interface FakeSpawned {
  pid?: number;
  writes: string[];
  on(event: string, cb: (...args: never[]) => void): unknown;
  kill(): void;
  stdin: { write(chunk: string): boolean; on(): unknown };
  stdout: { setEncoding(enc: string): void; on(event: string, cb: (chunk: string) => void): void };
}

const fakeChild = (onWrite?: (msg: ScriptedWrite) => void): FakeSpawned => {
  const exitCbs: Array<(...args: never[]) => void> = [];
  const dataCbs: Array<(chunk: string) => void> = [];
  const child = {
    pid: 4321,
    writes: [] as string[],
    on: (event: string, cb: (...args: never[]) => void) => {
      if (event === 'exit') exitCbs.push(cb);
      return undefined;
    },
    kill: () => {
      for (const cb of exitCbs) cb();
    },
    stdin: {
      write: (chunk: string) => {
        child.writes.push(chunk);
        try {
          onWriteHook?.(JSON.parse(chunk) as ScriptedWrite);
        } catch {
          /* 坏行不用管 */
        }
        return true;
      },
      on: () => undefined,
    },
    stdout: {
      setEncoding: () => undefined,
      on: (event: string, cb: (chunk: string) => void) => {
        if (event === 'data') dataCbs.push(cb);
      },
    },
  };
  const onWriteHook = onWrite;
  child.emit = (chunk: string) => {
    for (const cb of dataCbs) cb(chunk);
  };
  return child as FakeSpawned & { emit(chunk: string): void };
};

const laterRef: Array<() => void> = [];
const later = (fn: () => void): void => {
  laterRef.push(fn);
  setImmediate(() => {
    laterRef.shift()?.();
  });
};

describe('antigravity fork 提取（ACP session/fork → session/prompt → chunk 流）', () => {
  it('完整节拍：load → fork → onForkId → prompt → chunk 聚合返回', async () => {
    const child = fakeChild((msg) => {
      if (msg.id === 1)
        later(() => child.emit(`${JSON.stringify({ id: 1, result: {} })}\n`));
      if (msg.id === 2)
        later(() => child.emit(`${JSON.stringify({ id: 2, result: {} })}\n`));
      if (msg.id === 3)
        later(() => {
          child.emit(`${JSON.stringify({ id: 3, result: { sessionId: 'fork-1' } })}\n`);
          child.emit(
            `${JSON.stringify({
              method: 'session/update',
              params: { sessionId: 'fork-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: '第一段' } } },
            })}\n`,
          );
          // 源会话的 chunk 不混入
          child.emit(
            `${JSON.stringify({
              method: 'session/update',
              params: { sessionId: 'source-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: '源会话消息' } } },
            })}\n`,
          );
          child.emit(
            `${JSON.stringify({
              method: 'session/update',
              params: { sessionId: 'fork-1', update: { sessionUpdate: 'available_commands_update', commands: [] } },
            })}\n`,
          );
          child.emit(
            `${JSON.stringify({
              method: 'session/update',
              params: { sessionId: 'fork-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: '第二段' } } },
            })}\n`,
          );
          child.emit(`${JSON.stringify({ id: 4, result: { stopReason: 'end_turn' } })}\n`);
        });
    });
    const onForkId = vi.fn();
    const extract = createAgyForkExtract({ spawnImpl: (() => child) as never });
    const result = await extract.run({ sessionId: 'source-1', prompt: '总结', onForkId });
    expect(result).toBe('第一段第二段');
    expect(onForkId).toHaveBeenCalledWith('fork-1');
    // 节拍序：initialize → session/load → session/fork → session/prompt（fork id）
    const methods = child.writes
      .map((w) => (JSON.parse(w) as { method?: string }).method)
      .filter((m): m is string => Boolean(m));
    expect(methods).toEqual(['initialize', 'session/load', 'session/fork', 'session/prompt']);
    const forkReq = JSON.parse(child.writes.find((w) => w.includes('session/fork'))!) as {
      params: { sessionId: string };
    };
    expect(forkReq.params).toEqual({ sessionId: 'source-1' });
    const promptReq = JSON.parse(child.writes.find((w) => w.includes('session/prompt'))!) as {
      params: { sessionId: string; prompt: Array<{ type: string; text: string }> };
    };
    expect(promptReq.params).toEqual({ sessionId: 'fork-1', prompt: [{ type: 'text', text: '总结' }] });
  });

  it('session/load 报错 → null（fork 前置不成立即放弃）', async () => {
    const child = fakeChild((msg) => {
      if (msg.id === 1) later(() => child.emit(`${JSON.stringify({ id: 1, result: {} })}\n`));
      if (msg.id === 2) later(() => child.emit(`${JSON.stringify({ id: 2, error: { message: 'session not found' } })}\n`));
    });
    const extract = createAgyForkExtract({ spawnImpl: (() => child) as never });
    const result = await extract.run({ sessionId: 'nope', prompt: 'x', onForkId: vi.fn() });
    expect(result).toBeNull();
  });

  it('fork 回执缺 sessionId → null（不猜 fork id）', async () => {
    const child = fakeChild((msg) => {
      if (msg.id === 1) later(() => child.emit(`${JSON.stringify({ id: 1, result: {} })}\n`));
      if (msg.id === 2) later(() => child.emit(`${JSON.stringify({ id: 2, result: {} })}\n`));
      if (msg.id === 3) later(() => child.emit(`${JSON.stringify({ id: 3, result: {} })}\n`));
    });
    const extract = createAgyForkExtract({ spawnImpl: (() => child) as never });
    const result = await extract.run({ sessionId: 'source-1', prompt: 'x', onForkId: vi.fn() });
    expect(result).toBeNull();
  });

  it('空 prompt → 不起进程直接 null', async () => {
    let spawned = false;
    const extract = createAgyForkExtract({
      spawnImpl: (() => {
        spawned = true;
        return {} as never;
      }) as never,
    });
    const result = await extract.run({ sessionId: 's', prompt: '  ', onForkId: vi.fn() });
    expect(result).toBeNull();
    expect(spawned).toBe(false);
  });

  it('超时 → null', async () => {
    const child = fakeChild();
    const extract = createAgyForkExtract({ spawnImpl: (() => child) as never, timeoutMs: 5 });
    const result = await extract.run({ sessionId: 'source-1', prompt: 'x', onForkId: vi.fn() });
    expect(result).toBeNull();
  }, 1_000);
});
