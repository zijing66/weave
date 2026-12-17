import { availableParallelism } from 'node:os';
import { connect, createServer, type Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataRoots, getAuthPath } from '../db/paths.js';
import {
  RUNTIME_PROTOCOL_VERSION,
  runtimePipePath,
  type HostAckPayload,
  type HostInstanceSummary,
  type InstanceSpawnPayload,
  type RuntimeHostRequest,
  type RuntimeHostResponse,
} from './protocol.js';
import { InstanceManager, type InstanceEvent } from './instance-manager.js';
import { RuntimeHostClient } from './runtime-host-client.js';
import { ptySpawnOf, resolveWindowsCommand } from './windows-bin-resolver.js';
import { resolvePosixCommand } from './posix-bin-resolver.js';
import { spawnPty } from './adapters/windows-pty.js';

/**
 * Runtime Host 的 pipe server（agent-runtime-host-design.md §1–§3）：Host 常驻
 * 监听 Named Pipe，daemon 是 client。NDJSON 帧；首行必须是 hello（localToken
 * 校验），之后请求/响应按 id 关联、事件单向下行。
 */

/** 单连接下行缓冲上限：超过即丢 terminal.output（控制类事件永不丢），落 gap 标记。 */
const WRITE_LIMIT_BYTES = 4 * 1024 * 1024;

/** pipe 无连接且 0 活实例持续此时长 → 自退（Host 是 daemon 的守护进程，daemon
 *  崩溃/停机后不留常驻进程；断线重连窗口由 supervisor 侧重拉覆盖）。 */
const IDLE_EXIT_MS = 60 * 1000;

/** 资源自报周期（§13.3）：daemon 侧 10s 一拍聚合，Host 同拍。 */
const RESOURCE_REPORT_MS = 10_000;

export class RuntimeHostServer {
  private readonly manager: InstanceManager;
  private readonly localToken: string;
  private readonly hostId: string;
  private connections = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private droppedOutputs = 0;
  private sockets = new Set<Socket>();
  private readonly dataRootPath: string;

  constructor(
    private readonly dataDir: string,
    private readonly log: (msg: string) => void = (m) => console.log(`[weave-runtime] ${m}`),
  ) {
    const authPath = getAuthPath(dataDir);
    const auth = existsSync(authPath)
      ? (JSON.parse(readFileSync(authPath, 'utf8')) as { localToken?: string })
      : null;
    if (!auth?.localToken) throw new Error(`auth.json missing localToken (${authPath}) — start the daemon once first`);
    this.localToken = auth.localToken;
    this.dataRootPath = dataRoots(dataDir).data;
    this.hostId = this.loadOrCreateHostId();
    this.manager = new InstanceManager(spawnPty, (event) => this.onInstanceEvent(event));
  }

  private loadOrCreateHostId(): string {
    const file = `${dataRoots(this.dataDir).data}/runtime-host.json`;
    try {
      if (existsSync(file)) {
        const rec = JSON.parse(readFileSync(file, 'utf8')) as { hostId?: string };
        if (rec.hostId) return rec.hostId;
      }
    } catch {
      /* 坏文件重生成 */
    }
    return randomBytes(4).toString('hex');
  }

  /** 落盘 pid + hostId：daemon 连不上时按 pid 清僵尸 Host。只在**绑上 pipe 之后**
   *  写——绑不上的进程不覆盖在位者的记录（否则记录指向一个已退的 pid）。 */
  private writeRecord(): void {
    try {
      writeFileSync(
        `${this.dataRootPath}/runtime-host.json`,
        JSON.stringify({ hostId: this.hostId, pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
      );
    } catch {
      /* 落不了盘也能跑 */
    }
  }

  async start(): Promise<void> {
    const listenPath = runtimePipePath(this.dataRootPath);
    // 重启竞态：旧 Host 还在退场时 pipe 未放开，等它再试（12s 覆盖优雅退出的尾巴）。
    const deadline = Date.now() + 12_000;
    for (;;) {
      try {
        if (process.platform !== 'win32') await this.prepareUnixSocket(listenPath);
        await this.listenOnce(listenPath);
        break;
      } catch (e) {
        // pipe 被在位 Host 占着且它应答正常：让位退出（单实例锁 = pipe bind）。
        if (await this.yieldIfHostListening(listenPath)) {
          this.log('another runtime host is already listening — yielding');
          process.exit(0);
        }
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    this.writeRecord();
    this.scheduleIdleExit();
    this.startResourceReports();
  }

  private async yieldIfHostListening(listenPath: string): Promise<boolean> {
    const client = new RuntimeHostClient(listenPath, this.localToken);
    try {
      await client.connect(1_000);
      return true;
    } catch {
      return false;
    } finally {
      client.disconnect();
    }
  }

  private listenOnce(listenPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.onConnection(socket));
      server.once('error', (err) => {
        server.close();
        reject(err);
      });
      // listen 吃完整路径（Win `\\.\pipe\...`；POSIX = socket 文件路径）
      server.listen(listenPath, () => {
        this.log(`listening on ${listenPath} (hostId ${this.hostId})`);
        resolve();
      });
      this.server = server;
    });
  }

  /** 资源自报（§13.3）：进程内 process API 零开销，daemon 侧聚合进 metrics 帧。 */
  private startResourceReports(): void {
    let lastCpu = process.cpuUsage();
    let lastAt = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const usage = process.cpuUsage(lastCpu);
      lastCpu = process.cpuUsage();
      const elapsed = (now - lastAt) / 1000;
      lastAt = now;
      const payload: import('./protocol.js').ResourceReportPayload = {
        hostId: this.hostId,
        hostCpuPercent: elapsed > 0 ? Math.round((usage.user + usage.system) / 1e6 / elapsed * 1000) / 10 : 0,
        hostMemRssBytes: process.memoryUsage().rss,
        instances: this.manager.resourceSummaries(),
        at: now,
      };
      this.writeLine(JSON.stringify({ eventId: randomBytes(8).toString('hex'), type: 'resource.updated', payload, timestamp: now }), false);
    }, RESOURCE_REPORT_MS);
    timer.unref();
  }

  /** POSIX：socket 文件落在 cache/；stale 文件（无 Host 应答）unlink 后再 listen，活 Host 则如实拒绝。 */
  private async prepareUnixSocket(sockPath: string): Promise<void> {
    mkdirSync(path.dirname(sockPath), { recursive: true });
    if (!existsSync(sockPath)) return;
    const alive = await new Promise<boolean>((resolve) => {
      const probe = connect(sockPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, 500);
      probe.once('connect', () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (alive) throw new Error(`runtime host already listening at ${sockPath}`);
    try {
      rmSync(sockPath);
    } catch {
      /* unlink 失败交给 listen 的 EADDRINUSE 如实报 */
    }
  }

  private server: import('node:net').Server | null = null;

  private onConnection(socket: Socket): void {
    this.connections += 1;
    this.sockets.add(socket);
    this.cancelIdleExit();
    let authenticated = false;
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let msg: RuntimeHostRequest;
        try {
          msg = JSON.parse(line) as RuntimeHostRequest;
        } catch {
          this.respond({ id: '', success: false, error: 'malformed NDJSON line' });
          continue;
        }
        if (!authenticated) {
          if (msg.type !== 'hello') {
            socket.write(JSON.stringify({ id: msg.id, success: false, error: 'handshake required' }) + '\n');
            socket.destroy();
            return;
          }
          const verdict = this.verifyHello(msg.payload);
          if (verdict !== 'ok') {
            const error = verdict === 'protocol' ? 'protocol mismatch' : 'auth failed';
            socket.write(JSON.stringify({ id: msg.id, success: false, error }) + '\n');
            socket.destroy();
            return;
          }
          authenticated = true;
          this.respond({ id: msg.id, success: true, payload: this.ack() });
          continue;
        }
        void this.handleRequest(msg);
      }
    });
    const gone = () => {
      this.sockets.delete(socket);
      this.connections -= 1;
      if (this.connections <= 0) this.scheduleIdleExit();
    };
    socket.on('close', gone);
    socket.on('error', gone);
  }

  private verifyHello(payload: unknown): 'ok' | 'protocol' | 'auth' {
    const hello = payload as { localToken?: string; protocolVersion?: number } | undefined;
    if (!hello || hello.protocolVersion !== RUNTIME_PROTOCOL_VERSION) return 'protocol';
    const provided = hello.localToken ?? '';
    const a = Buffer.from(provided);
    const b = Buffer.from(this.localToken);
    return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'auth';
  }

  private ack(): HostAckPayload {
    return {
      hostId: this.hostId,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      weaveVersion: process.env.WEAVE_VERSION ?? 'dev',
      instances: this.manager.summaries(),
    };
  }

  private async handleRequest(msg: RuntimeHostRequest): Promise<void> {
    try {
      const payload = await this.route(msg);
      this.respond({ id: msg.id, success: true, payload });
    } catch (err) {
      this.respond({
        id: msg.id,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async route(msg: RuntimeHostRequest): Promise<unknown> {
    switch (msg.type) {
      case 'ping':
        return { pong: true };
      case 'instance.spawn': {
        const raw = msg.payload as InstanceSpawnPayload;
        // npm shim 不能被 CreateProcess 解析（Windows PoC 定案）——Host 侧统一走平台解析链
        const resolved =
          process.platform === 'win32'
            ? resolveWindowsCommand(raw.command, raw.args)
            : resolvePosixCommand(raw.command, raw.args);
        const { file, args } = ptySpawnOf(resolved);
        const spawn = posixSandboxWrap(raw.sandbox, file, args);
        return this.manager.spawn({
          ...raw,
          command: spawn.file,
          args: spawn.args,
        });
      }
      case 'instance.stdin':
        this.manager.stdin(msg.instanceId!, (msg.payload as { data: string }).data);
        return {};
      case 'instance.resize': {
        const { cols, rows } = msg.payload as { cols: number; rows: number };
        this.manager.resize(msg.instanceId!, cols, rows);
        return {};
      }
      case 'instance.kill':
        this.manager.kill(msg.instanceId!);
        return {};
      case 'instance.replay': {
        const { after } = msg.payload as { after: number };
        return { entries: this.manager.replayAfter(msg.instanceId!, after) };
      }
      case 'instances.list':
        return { instances: this.manager.summaries() };
      case 'shutdown.graceful':
        this.log('graceful shutdown requested');
        void this.shutdown(process.exit);
        return {};
      default:
        throw new Error(`unknown request type "${msg.type}"`);
    }
  }

  private respond(res: RuntimeHostResponse): void {
    this.writeLine(JSON.stringify(res), false);
  }

  /** 事件单向下行（复制到全部连接；背压见 writeLine）。 */
  private onInstanceEvent(event: InstanceEvent): void {
    const frame =
      event.type === 'terminal.output'
        ? { type: event.type, instanceId: event.instanceId, sequence: event.sequence, data: event.data }
        : event.type === 'terminal.resize'
          ? { type: event.type, instanceId: event.instanceId, sequence: event.sequence, cols: event.cols, rows: event.rows }
          : { type: event.type, instanceId: event.instanceId, ...('exitCode' in event ? { exitCode: event.exitCode } : { osPid: (event as { osPid: number }).osPid }) };
    this.writeLine(JSON.stringify({ eventId: randomBytes(8).toString('hex'), timestamp: Date.now(), ...frame }), event.type === 'terminal.output');
    if (event.type === 'instance.exited') this.scheduleIdleExit();
  }

  /**
   * 下行写：缓冲超限丢 terminal.output（计数），恢复后补一枚 gap 标记——控制类
   * 事件（instance.*）与响应永不丢。pty 句柄拖进程（PoC），写必须非阻塞。
   */
  private writeLine(line: string, isOutput: boolean): void {
    const sock = [...this.sockets];
    if (sock.length === 0) return; // 无人听：Host ring 已存，重连补拉
    for (const s of sock) {
      if (s.destroyed || s.writableLength > WRITE_LIMIT_BYTES) {
        if (isOutput) this.droppedOutputs += 1;
        continue;
      }
      if (this.droppedOutputs > 0) {
        const gap = JSON.stringify({
          eventId: randomBytes(8).toString('hex'),
          type: 'terminal.gap',
          dropped: this.droppedOutputs,
          timestamp: Date.now(),
        });
        this.droppedOutputs = 0;
        s.write(gap + '\n');
      }
      s.write(line + '\n');
    }
  }

  private scheduleIdleExit(): void {
    this.cancelIdleExit();
    if (this.manager.activeCount() > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.connections <= 0 && this.manager.activeCount() === 0) {
        this.log('idle exit');
        void this.shutdown(process.exit);
      }
    }, IDLE_EXIT_MS);
    this.idleTimer.unref();
  }

  private cancelIdleExit(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** 唯一退出路径：先杀全部实例（pty 句柄拖住 node，PoC 实测）。 */
  async shutdown(exit: (code?: number) => void): Promise<void> {
    this.cancelIdleExit();
    await this.manager.killAll();
    for (const s of this.sockets) s.destroy();
    this.server?.close();
    if (process.platform !== 'win32') {
      try {
        rmSync(runtimePipePath(this.dataRootPath));
      } catch {
        /* socket 文件不在了就不管 */
      }
    }
    exit(0);
  }
}

export type { HostInstanceSummary };

/** Linux 的启动文件与 argv 一起包装；不能把 systemd 参数传给原命令。 */
export function posixSandboxWrap(
  sandbox: InstanceSpawnPayload['sandbox'],
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  cores: number = availableParallelism(),
): { file: string; args: string[] } {
  if (!sandbox || platform !== 'linux') return { file, args };
  const props: string[] = [];
  if (sandbox.tier === 'strict') {
    if (sandbox.memoryBytes) props.push('-p', `MemoryMax=${sandbox.memoryBytes}`);
    if (sandbox.cpuRate) {
      // systemd CPUQuota 按单核百分比计，cpuRate 按全机万分比计。
      const quotaPercent = Math.max(1, Math.round((sandbox.cpuRate / 10_000) * cores * 100));
      props.push('-p', `CPUQuota=${quotaPercent}%`);
    }
  }
  return {
    file: 'systemd-run',
    args: ['--user', '--scope', ...props, '--', 'nice', '-n', '10', file, ...args],
  };
}
