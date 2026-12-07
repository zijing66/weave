import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCodexPrecreate } from '../resume.js';

/**
 * codex 预建面的 JSON-RPC 状态机：真实 app-server 不起——spawn 注入 fake。
 * 预期节拍：initialize → thread/start {cwd} → thread/read {includeTurns:true}
 * （物化触发记，结果不看）→ thread/read（取 rollout 路径）→ existsSync 验落盘
 * → 返回 thread id。失败路：start 无 id / rollout 未落盘 / 超时 → null。
 */

interface ScriptedWrite {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

interface FakeSpawned {
  pid?: number;
  writes: string[];
  emitToStdout(chunk: string): void;
  on(event: string, cb: (...args: never[]) => void): unknown;
  kill(): void;
  stdin: { write(chunk: string): boolean; on(event: string, cb: (...a: never[]) => void): unknown; end(): void };
  stdout: { setEncoding(enc: string): void; on(event: string, cb: (chunk: string) => void): void };
}

const fakeChild = (onWrite?: (msg: ScriptedWrite) => void): FakeSpawned => {
  const child = {
    pid: 4321,
    writes: [] as string[],
    emitToStdout: (_chunk: string) => {},
  };
  const exitCbs: Array<(...args: never[]) => void> = [];
  const dataCbs: Array<(chunk: string) => void> = [];
  child.emitToStdout = (chunk: string) => {
    for (const cb of dataCbs) cb(chunk);
  };
  const spawned: FakeSpawned = {
    ...child,
    on: (event, cb) => {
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
          onWrite?.(JSON.parse(chunk) as ScriptedWrite);
        } catch {
          /* 脚本不用管坏行 */
        }
        return true;
      },
      on: () => undefined,
      end: () => undefined,
    },
    stdout: {
      setEncoding: () => undefined,
      on: (event, cb) => {
        if (event === 'data') dataCbs.push(cb);
      },
    },
  };
  return spawned;
};

const laterRef: Array<() => void> = [];
const later = (fn: () => void): void => {
  laterRef.push(fn);
  setImmediate(() => {
    const next = laterRef.shift();
    next?.();
  });
};

const feed = (child: FakeSpawned, msg: unknown): void => {
  child.emitToStdout(`${JSON.stringify(msg)}\n`);
};

describe('codex 预建（app-server thread/start → read 物化 → 落盘验证）', () => {
  it('完整节拍：start → 物化 read → path 落盘 → 返回 thread id', async () => {
    const rollout = path.join(mkdtempSync(path.join(tmpdir(), 'codex-precreate-')), 'rollout-x.jsonl');
    writeFileSync(rollout, '{}');
    const child = fakeChild((msg) => {
      if (msg.id === 1) later(() => feed(child, { id: 1, result: {} }));
      if (msg.method === 'thread/start')
        later(() => feed(child, { id: 2, result: { thread: { id: 'thread-t1' } } }));
      if (msg.method === 'thread/read')
        later(() => feed(child, { id: msg.id, result: { thread: { id: 'thread-t1', path: rollout } } }));
    });
    const precreate = createCodexPrecreate({ spawnImpl: (() => child) as never });
    const id = await precreate('D:\\work');
    expect(id).toBe('thread-t1');
    // start 带 cwd；物化 read 带 includeTurns（0.174：报错也已完成 persist）
    const startReq = JSON.parse(child.writes.find((w) => w.includes('thread/start'))!) as {
      params: { cwd: string };
    };
    expect(startReq.params).toEqual({ cwd: 'D:\\work' });
    const materializeReq = JSON.parse(
      child.writes.find((w) => w.includes('"includeTurns":true'))!,
    ) as { method: string; params: { threadId: string; includeTurns: boolean } };
    expect(materializeReq.params).toEqual({ threadId: 'thread-t1', includeTurns: true });
  });

  it('thread/start 无 id → null', async () => {
    const child = fakeChild((msg) => {
      if (msg.id === 1) later(() => feed(child, { id: 1, result: {} }));
      if (msg.method === 'thread/start') later(() => feed(child, { id: 2, result: {} }));
    });
    const precreate = createCodexPrecreate({ spawnImpl: (() => child) as never });
    expect(await precreate('D:\\work')).toBeNull();
  });

  it('rollout 未落盘（read 的 path 不存在）→ null（回落裸起）', async () => {
    const child = fakeChild((msg) => {
      if (msg.id === 1) later(() => feed(child, { id: 1, result: {} }));
      if (msg.method === 'thread/start')
        later(() => feed(child, { id: 2, result: { thread: { id: 'thread-t1' } } }));
      if (msg.method === 'thread/read')
        later(() =>
          feed(child, {
            id: msg.id,
            result: { thread: { id: 'thread-t1', path: path.join(tmpdir(), 'definitely-missing-rollout.jsonl') } },
          }),
        );
    });
    const precreate = createCodexPrecreate({ spawnImpl: (() => child) as never });
    expect(await precreate('D:\\work')).toBeNull();
  });

  it('超时 → null', async () => {
    const child = fakeChild();
    const precreate = createCodexPrecreate({ spawnImpl: (() => child) as never, timeoutMs: 5 });
    expect(await precreate('D:\\work')).toBeNull();
  }, 1_000);
});
