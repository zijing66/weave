import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../db/db.js';
import { AgentInstanceRepository } from '../../repositories/agent-instances.js';
import { dataRoots, getAuthPath } from '../../db/paths.js';
import { runtimePipePath, RUNTIME_PROTOCOL_VERSION } from '../protocol.js';
import { RuntimeSupervisor } from '../supervisor.js';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 断线自愈 / single-flight / 停机不复活（守护 6 项的服务端闸）：
 * 假 Host 走真 Named Pipe——客户端、握手、断线回调全是真实链路。
 */
describe('RuntimeSupervisor 守护', () => {
  let dataDir: string;
  let db: DatabaseSync;
  let server: Server;
  let sockets: Set<Socket>;
  let connections: number;
  let pipePath: string;
  let spawnCalls: number;
  let current: RuntimeSupervisor | null = null;

  /** 假 Host 回报的实例清单（测试用例可改写；空 = 无实例）。 */
  let fakeInstances: Array<{ id: string; status: string }> = [];
  /** 假 Host 延迟 hello 应答（测超时不误杀）；0 = 立即回。 */
  let helloDelayMs = 0;
  /** 假 Host 对 hello 回错误（测握手失败不杀不 spawn）；null = 正常 ack。 */
  let helloError: string | null = null;
  /** 假 Host 收 shutdown.graceful 后的行为：silent = 不应答；ack-hang = 应答后卡住不退。 */
  let shutdownBehavior: 'normal' | 'silent' | 'ack-hang' = 'normal';

  const startFakeHost = (): Promise<void> =>
    new Promise((resolve) => {
      server = createServer((socket) => {
        connections += 1;
        sockets.add(socket);
        socket.setEncoding('utf8');
        let buf = '';
        socket.on('data', (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            let msg: { id?: string; type?: string };
            try {
              msg = JSON.parse(line) as { id?: string; type?: string };
            } catch {
              continue;
            }
            if (msg.id == null) continue;
            const payload =
              msg.type === 'hello'
                ? { hostId: 'fake-host', protocolVersion: RUNTIME_PROTOCOL_VERSION, weaveVersion: 'test', instances: [] }
                : msg.type === 'instances.list'
                  ? { instances: fakeInstances }
                  : {};
            // 假 Host 模拟真 Host 的优雅退出：回 ack 后毁连接（真 Host shutdown 是 destroy）
            if (msg.type === 'shutdown.graceful') {
              if (shutdownBehavior === 'silent') return;
              socket.write(JSON.stringify({ id: msg.id, success: true, payload: {} }) + '\n');
              if (shutdownBehavior === 'ack-hang') return;
              socket.destroy();
              return;
            }
            if (msg.type === 'hello' && helloError) {
              socket.write(JSON.stringify({ id: msg.id, success: false, error: helloError }) + '\n');
              socket.destroy();
              return;
            }
            if (msg.type === 'hello' && helloDelayMs > 0) {
              setTimeout(() => {
                if (!socket.destroyed) {
                  socket.write(JSON.stringify({ id: msg.id, success: true, payload }) + '\n');
                }
              }, helloDelayMs);
              continue;
            }
            socket.write(JSON.stringify({ id: msg.id, success: true, payload }) + '\n');
          }
        });
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
      });
      server.listen(pipePath, () => resolve());
    });

  const makeSupervisor = (): RuntimeSupervisor => {
    const sup = new RuntimeSupervisor(
      new AgentInstanceRepository(db),
      dataDir,
      () => {},
      async () => {
        spawnCalls += 1;
      },
    );
    current = sup;
    return sup;
  };

  const waitUntil = async (fn: () => boolean): Promise<void> => {
    for (let i = 0; i < 500; i++) {
      if (fn()) return;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error('condition not met');
  };

  /** stopHost 内会扫命令行清僵尸 Host（假定时器下 delay 要手动推进）。 */
  const awaitWithTimers = async <T>(p: Promise<T>): Promise<T> => {
    let settled = false;
    p.then(
      () => (settled = true),
      () => (settled = true),
    );
    while (!settled) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise((r) => setImmediate(r));
    }
    return p;
  };

  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'weave-sup-'));
    const local = dataRoots(dataDir).local;
    mkdirSync(local, { recursive: true });
    writeFileSync(getAuthPath(dataDir), JSON.stringify({ localToken: 'test-token' }));
    pipePath = runtimePipePath(dataRoots(dataDir).data);
    db = openDatabase(':memory:');
  });

  afterAll(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // 只 fake 毫秒计时器：setImmediate / I/O 留真——waitUntil 靠它们推进
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    sockets = new Set();
    connections = 0;
    spawnCalls = 0;
    fakeInstances = [];
    helloDelayMs = 0;
    helloError = null;
    shutdownBehavior = 'normal';
    await startFakeHost();
  });

  afterEach(async () => {
    // 跨测试不留活 supervisor：它的自愈定时器会在别的测试里重连这条 pipe
    current?.stop();
    current = null;
    // 先毁连接再关监听：server.close 的回调要等所有连接断开才回
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.useRealTimers();
  });

  it('并发 ensureHost 共享一次连接（single-flight）', async () => {
    const sup = makeSupervisor();
    await sup.ensureHost();
    // 已连即复用：再调直接返回，不起第二条连接
    const before = connections;
    await sup.ensureHost();
    expect(connections).toBe(before);
    expect(spawnCalls).toBe(0);
  });

  it('连接失败时并发调用只 spawn 一次', async () => {
    // 假 Host 停掉 → 连接必失败 → 走 spawn 桩
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const sup = makeSupervisor();
    const p = Promise.allSettled([sup.ensureHost(), sup.ensureHost()]);
    await vi.advanceTimersByTimeAsync(60_000);
    const [a, b] = await p;
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    expect(spawnCalls).toBe(1);
  });

  it('连接超时不误判 stale：不 kill、不 spawn，退避重连成功', async () => {
    vi.useRealTimers();
    helloDelayMs = 1_700;
    const sup = makeSupervisor();
    await sup.ensureHost();
    expect(spawnCalls).toBe(0);
    expect(sup.connected).toBe(true);
  }, 15_000);

  it('握手失败不杀不 spawn，如实报错', async () => {
    helloError = 'protocol mismatch';
    const sup = makeSupervisor();
    await expect(sup.ensureHost()).rejects.toThrow('runtime host handshake failed');
    expect(spawnCalls).toBe(0);
    expect(sup.connected).toBe(false);
  });

  it('onHostReady 在已连接时注册立即触发', async () => {
    const sup = makeSupervisor();
    await sup.ensureHost();
    let fired = 0;
    sup.onHostReady(() => (fired += 1));
    expect(fired).toBe(1);
  });

  it('运行中断线后 30s 自动重连（自愈）', async () => {
    const sup = makeSupervisor();
    let reachable: boolean | null = null;
    sup.onStatus((v) => (reachable = v));
    await sup.ensureHost();
    expect(reachable).toBe(true);
    // 服务端掐掉连接 → 断线回调 → 重试上闸
    for (const s of [...sockets]) s.destroy();
    await waitUntil(() => reachable === false);
    expect(sup.connected).toBe(false);
    // 断线后没有任何新请求（这正是旧缺口的窗口）——只靠定时器自愈
    await vi.advanceTimersByTimeAsync(30_000 + 5_000);
    await waitUntil(() => sup.connected);
    expect(reachable).toBe(true);
  });

  it('stop 后不再重连/拉起（手动停止不复活）', async () => {
    const sup = makeSupervisor();
    await sup.ensureHost();
    sup.stop();
    for (const s of [...sockets]) s.destroy();
    await waitUntil(() => !sup.connected);
    const before = connections;
    await vi.advanceTimersByTimeAsync(120_000);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(sup.connected).toBe(false);
    expect(connections).toBe(before); // 没有重连
    await expect(sup.ensureHost()).rejects.toThrow();
    expect(spawnCalls).toBe(0);
  });

  it('孤儿只报增量：同一枚孤儿连拍不重复刷屏，消失后重报', async () => {
    const logs: string[] = [];
    const sup = new RuntimeSupervisor(
      new AgentInstanceRepository(db),
      dataDir,
      (m) => logs.push(m),
      async () => {
        spawnCalls += 1;
      },
    );
    current = sup;
    await sup.ensureHost();
    fakeInstances = [{ id: 'wvt-orphan-1', status: 'running' }];
    const first = await sup.reconcile();
    expect(first.orphans.map((o) => o.id)).toEqual(['wvt-orphan-1']);
    expect(logs.filter((m) => m.includes('wvt-orphan-1'))).toHaveLength(1);
    // 同一枚再来一拍：不重复报
    const second = await sup.reconcile();
    expect(second.orphans.map((o) => o.id)).toEqual(['wvt-orphan-1']);
    expect(logs.filter((m) => m.includes('wvt-orphan-1'))).toHaveLength(1);
    // 孤儿消失（Host 清空）后：集合除名，再现身时重报
    fakeInstances = [];
    await sup.reconcile();
    fakeInstances = [{ id: 'wvt-orphan-1', status: 'running' }];
    await sup.reconcile();
    expect(logs.filter((m) => m.includes('wvt-orphan-1'))).toHaveLength(2);
  });

  it('stopHost 置手停闸：断线不自愈、对账停摆；ensureHost/startHost 解除并拉起', async () => {
    const sup = makeSupervisor();
    await sup.ensureHost();
    expect(sup.connected).toBe(true);
    await awaitWithTimers(sup.stopHost());
    await waitUntil(() => !sup.connected);
    const before = connections;
    await vi.advanceTimersByTimeAsync(120_000);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(sup.connected).toBe(false);
    expect(connections).toBe(before); // 手停闸压住自愈
    // 用户点启动：闸解除 + 重连（假 Host 还在 pipe 上，不需 spawn）
    await sup.startHost();
    await waitUntil(() => sup.connected);
    expect(connections).toBe(before + 1);
    // 解除后断线照常自愈
    for (const s of [...sockets]) s.destroy();
    await waitUntil(() => !sup.connected);
    await vi.advanceTimersByTimeAsync(30_000 + 5_000);
    await waitUntil(() => sup.connected);
  });

  it('restartHost：断开旧连接后拉起新连接', async () => {
    const sup = makeSupervisor();
    await sup.ensureHost();
    const firstConnections = connections;
    await awaitWithTimers(sup.restartHost());
    await waitUntil(() => sup.connected);
    expect(connections).toBeGreaterThanOrEqual(firstConnections + 1);
    expect(sup.connected).toBe(true);
  });

  it('转换期互斥：starting 中再点启动直接拒，完成回 idle', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sup = new RuntimeSupervisor(
      new AgentInstanceRepository(db),
      dataDir,
      () => {},
      async () => {
        await gate;
      },
    );
    current = sup;
    const first = sup.startHost();
    await waitUntil(() => sup.status.phase === 'starting');
    await expect(sup.startHost()).rejects.toThrow('runtime host is starting');
    release();
    const p = first.catch(() => {});
    await vi.advanceTimersByTimeAsync(60_000);
    await p;
    expect(sup.status.phase).toBe('idle');
  });

  it('stopHost 连不上时按命令行扫出僵尸 Host 并清掉（shutdown 送不进去）', async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // 命令行带 host-entry 与本数据目录：扫描判据认的就是这两样
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'host-entry', dataDir], {
      stdio: 'ignore',
    });
    const sup = makeSupervisor();
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await sup.stopHost();
    await exited;
    expect(sup.connected).toBe(false);
  }, 20_000);

  it('stopHost 连接在但 Host 不应答：请求超时后按命令行清掉僵尸 Host', async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // 正式 pipe 上挂不应答的假 Host；另起一个命令行带 host-entry 的进程当被清对象
    shutdownBehavior = 'silent';
    await startFakeHost();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'host-entry', dataDir], {
      stdio: 'ignore',
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const sup = makeSupervisor();
    await sup.ensureHost();
    await sup.stopHost();
    await exited;
    expect(sup.connected).toBe(false);
  }, 30_000);

  it('stopHost：Host 回了 shutdown 应答但杀实例卡住不退 → 仍按命令行清掉', async () => {
    vi.useRealTimers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    shutdownBehavior = 'ack-hang';
    await startFakeHost();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'host-entry', dataDir], {
      stdio: 'ignore',
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const sup = makeSupervisor();
    await sup.ensureHost();
    await sup.stopHost();
    await exited;
    expect(sup.connected).toBe(false);
  }, 30_000);

  it('liveInstanceIds：不在线 = 空集，在线 = Host 实报集', async () => {
    const sup = makeSupervisor();
    expect(await sup.liveInstanceIds()).toEqual(new Set());
    await sup.ensureHost();
    fakeInstances = [{ id: 'wvi-live-1', status: 'running' }];
    expect(await sup.liveInstanceIds()).toEqual(new Set(['wvi-live-1']));
  });

  it('spawn 失败仍如实报错，但挂自愈重试——Host 回到 pipe 后自动连上', async () => {
    // 假 Host 停掉 → spawn 完仍连不上（桩只计数不真起进程）
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const sup = makeSupervisor();
    const p = sup.ensureHost().catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('cannot reach or spawn the runtime host');
    expect(spawnCalls).toBe(1);
    expect(sup.connected).toBe(false);
    // Host 恢复监听 → 下一拍自愈重试连上（无需任何用户动作）
    await startFakeHost();
    await vi.advanceTimersByTimeAsync(30_000 + 5_000);
    await waitUntil(() => sup.connected);
    expect(sup.connected).toBe(true);
  });

  it('事件泵写库抛错（如瞬时 SQLITE_BUSY）吞掉记日志，不抛成未处理 rejection', async () => {
    const logs: string[] = [];
    const sup = new RuntimeSupervisor(
      {
        markRunning: () => {
          throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
        },
      } as unknown as AgentInstanceRepository,
      dataDir,
      (m) => logs.push(m),
      async () => {},
    );
    current = sup;
    await expect(
      sup.handleEvent({ eventId: 'e1', timestamp: 0, type: 'instance.started', instanceId: 'i1' }),
    ).resolves.toBeUndefined();
    expect(logs.some((m) => m.includes('database is locked') && m.includes('i1'))).toBe(true);
  });
});
