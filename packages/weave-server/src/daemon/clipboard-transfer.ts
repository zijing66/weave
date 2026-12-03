import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildAckMessage,
  parseMessage,
  ScpReceiver,
  ScpTransport,
  type ScpClipboard,
  type ScpFileState,
} from '@weavecode/transport';
import { dataRoots } from '../db/paths.js';

/**
 * 传输服务（右下浮球「发送接收」页的引擎）：SCP/USCP 协议经可插拔介质摆渡文件。
 * 协议引擎 = @weavecode/transport 的 ScpTransport/ScpReceiver；本文件补三块：
 * 介质注册表（系统剪贴板 / 共享文件夹——虚拟机共享目录即Horizon场景）、
 * 每介质单监听闸、重发逻辑（发送中自动响应 RETRANSMIT + 手动从第 N 块重发）。
 */

/** 系统剪贴板（win32 走 PowerShell）。 */
export class PowerShellClipboard implements ScpClipboard {
  private static run(args: string[], input?: string, timeoutMs = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ...args], {
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('clipboard command timeout'));
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(`clipboard exit ${code}: ${err.slice(0, 200)}`));
      });
      if (input !== undefined) {
        child.stdin.end(input, 'utf8');
      } else {
        child.stdin.end();
      }
    });
  }

  async readText(): Promise<string> {
    const raw = await PowerShellClipboard.run(['[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard']);
    return raw.replace(/\r?\n$/, '');
  }

  async writeText(text: string): Promise<void> {
    await PowerShellClipboard.run(
      ['[Console]::InputEncoding=[Text.Encoding]::UTF8; $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t'],
      text,
    );
  }
}

/** 共享文件夹介质：一消息一文件（VMware/Horizon 共享目录即通路）。 */
export class FolderClipboard implements ScpClipboard {
  private seen = new Set<string>();
  private seq = 0;
  constructor(readonly dir: string) {}

  async writeText(text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    // 名字前缀时间戳 + 单调序号：同毫秒多写也保序（readText 按名排序即按写入序）
    const name = `msg-${Date.now().toString(36)}-${(this.seq++).toString(36).padStart(6, '0')}.txt`;
    await writeFile(path.join(this.dir, name), text, 'utf8');
  }

  async readText(): Promise<string> {
    let names: string[] = [];
    try {
      names = (await readdir(this.dir)).filter((n) => n.endsWith('.txt')).sort();
    } catch {
      return '';
    }
    for (const n of names) {
      if (this.seen.has(n)) continue;
      this.seen.add(n);
      try {
        return await readFile(path.join(this.dir, n), 'utf8');
      } catch {
        continue;
      }
    }
    return '';
  }
}

/** 介质注册表项：id 是配置选择键；每会话 create 一块新板（folder 板带扫描游标）。 */
export interface TransferMedium {
  id: string;
  label: string;
  create(options?: { dir?: string }): ScpClipboard | Promise<ScpClipboard>;
}

export interface TransferProgress {
  transferId: string;
  mediumId: string;
  filename: string;
  totalChunks: number;
  sentChunks: number;
  status: 'pending' | 'sending' | 'done' | 'failed';
  /** 可靠性档位：udp = 广播尽力而为；tcp = 滑窗确认。 */
  reliability: 'udp' | 'tcp';
  /** TCP 档：对端累积确认已连续收齐到的块数（滑窗下界）。 */
  ackedThrough?: number;
  /** 实测速率（字节/秒）；非 sending 态为 undefined。 */
  bytesPerSecond?: number;
  /** 对端已确认收齐校验过（ACK 回执）；确认窗超时未回 = false（广播语义降级，不等于失败）。 */
  acknowledged?: boolean;
  error?: string;
}

export interface ReceivedFile {
  mediumId: string;
  transferId: string;
  fileIndex: number;
  filename: string;
  fileSize: number;
  mimeType: string;
  status: 'receiving' | 'complete' | 'failed';
  receivedChunks: number;
  totalChunks: number;
  missingSeqs: number[];
  error?: string;
}

interface SendRecord {
  transferId: string;
  mediumId: string;
  filename: string;
  data: Uint8Array;
  chunkSize: number;
  totalChunks: number;
  mode: 'SCP' | 'USCP';
  status: 'sending' | 'done' | 'failed';
  at: number;
}

interface SendState {
  tx: ScpTransport;
  progress: TransferProgress;
  record: SendRecord;
  resendRounds: number;
  readerTimer: ReturnType<typeof setInterval>;
  /** 对端 ACK（收尾回执）：undefined = 确认窗未落定；true/false = 已确认/被拒。 */
  ack?: boolean;
  /** TCP 档累积确认：已连续收齐到该 seq（ exclusive 下界，即对端期望的下一块）。 */
  ackedThrough?: number;
}

interface ReceiveState {
  mediumId: string;
  tx: ScpTransport;
  timer: ReturnType<typeof setInterval>;
  receiver: ScpReceiver;
  files: Map<string, ReceivedFile>;
  data: Map<string, Uint8Array>;
  lastError?: string;
}

interface MediumSession {
  medium: TransferMedium;
  dir?: string;
  send: SendState | null;
  receive: ReceiveState | null;
}

const MAX_RESEND_ROUNDS = 3;
const MAX_HISTORY = 4;
const SEND_INTERVAL_MS = 250;
const RECEIVE_TICK_MS = 500;
const DEFAULT_ACK_WINDOW_MS = 15_000;

export class ClipboardTransferService {
  private readonly sessions = new Map<string, MediumSession>();
  private readonly history = new Map<string, SendRecord>();
  private onEvent: (() => void) | null = null;

  constructor(
    private readonly mediums: TransferMedium[],
    /** ACK 确认窗宽（ms）：广播回执多快能指望回来，随介质 RTT 配。 */
    private readonly ackWindowMs: number = DEFAULT_ACK_WINDOW_MS,
  ) {}

  setNotifier(fn: () => void): void {
    this.onEvent = fn;
  }

  private notify(): void {
    this.onEvent?.();
  }

  /** 介质单写上限（ ScpClipboard.maxWriteBytes ）：每次 create 探一次，报错按不限处理。 */
  private async maxWriteBytesOf(session: MediumSession): Promise<number | undefined> {
    try {
      const probe = await session.medium.create({ dir: session.dir });
      return probe.maxWriteBytes;
    } catch {
      return undefined;
    }
  }

  mediumList(): Array<{ id: string; label: string }> {
    return this.mediums.map((m) => ({ id: m.id, label: m.label }));
  }

  /** 介质注册表原项读面（插件重载全量替换时保留内置项用）。 */
  mediumsOf(): TransferMedium[] {
    return [...this.mediums];
  }

  /**
   * 全量替换介质注册表（插件重载语义）。活动中（监听中/发送中）的介质保留旧
   * 实例继续跑完，其余换成新表——不做热迁移，活动中插件的更新等下一轮生效。
   */
  replaceMediums(mediums: TransferMedium[]): void {
    for (const [id, session] of this.sessions) {
      if (session.send || session.receive) continue; // 活动中保留旧表项
      this.sessions.delete(id);
    }
    this.mediums.splice(0, this.mediums.length, ...mediums);
  }

  private sessionOf(mediumId: string, dir?: string): MediumSession {
    const medium = this.mediums.find((m) => m.id === mediumId);
    if (!medium) throw new Error(`未知通路: ${mediumId}`);
    let session = this.sessions.get(mediumId);
    if (!session) {
      session = { medium, dir, send: null, receive: null };
      this.sessions.set(mediumId, session);
    } else if (dir !== undefined) {
      session.dir = dir;
    }
    return session;
  }

  // ---- 发送 ----

  async sendFile(params: {
    mediumId: string;
    filename: string;
    mimeType: string;
    dataBase64: string;
    mode?: 'SCP' | 'USCP';
    chunkSize?: number;
    /** 可靠性档位：udp（默认）= 定速广播发完即 done；tcp = 滑窗 + 逐窗等 ACK（流量控制）。 */
    reliability?: 'udp' | 'tcp';
    /** TCP 档窗口宽（块数）：每发 W 块停等累积确认；W=1 即停等协议。 */
    windowSize?: number;
  }): Promise<TransferProgress> {
    const session = this.sessionOf(params.mediumId);
    if (session.send) throw new Error('该通路发送进行中');
    const data = new Uint8Array(Buffer.from(params.dataBase64, 'base64'));
    const maxWrite = await this.maxWriteBytesOf(session);
    // 介质单写上限约束协议消息全长（START 的 mimeType、CHUNK 的 base64 都要装得下）：
    // guestinfo 介质走 spawn 命令行传值，超长即 spawn ENAMETOOLONG。
    const chunkSize = Math.min(
      Math.max(params.chunkSize ?? 64 * 1024, 1024),
      1024 * 1024,
      maxWrite === undefined ? Infinity : Math.max(1024, Math.floor(maxWrite / 2)),
    );
    const totalChunks = Math.max(1, Math.ceil(data.length / chunkSize));
    const transferId = `wt-${Date.now().toString(36)}`;
    const tcp = params.reliability === 'tcp';
    const windowSize = Math.max(1, params.windowSize ?? 8);
    const record: SendRecord = {
      transferId,
      mediumId: params.mediumId,
      filename: params.filename,
      data,
      chunkSize,
      totalChunks,
      mode: params.mode ?? 'SCP',
      status: 'sending',
      at: Date.now(),
    };
    const progress: TransferProgress = {
      transferId,
      mediumId: params.mediumId,
      filename: params.filename,
      totalChunks,
      sentChunks: 0,
      status: 'sending',
      reliability: tcp ? 'tcp' : 'udp',
    };
    const clip = await session.medium.create({ dir: session.dir });
    const tx = new ScpTransport({ clipboard: clip, mode: record.mode });
    // 发送期间挂只读旁听：RETRANSMIT → 自动补发；ACK → TCP 档推进滑窗 / UDP 档记收尾确认。
    const readerTx = new ScpTransport({ clipboard: clip, mode: record.mode });
    const state: SendState = { tx, progress, record, resendRounds: 0, readerTimer: setInterval(() => void readerTx.tick().catch(() => {}), 300) };
    session.send = state;
    this.remember(record);
    this.notify();
    readerTx.onFrame((f) => {
      const m = parseMessage(new TextDecoder().decode(f.payload));
      if (m?.transferId !== transferId) return;
      if (m.type === 'RETRANSMIT') {
        void this.resendInternal(session, record, m.fromSeq).catch(() => {});
      } else if (m.type === 'ACK') {
        if (m.nextSeq !== undefined) state.ackedThrough = Math.max(state.ackedThrough ?? 0, m.nextSeq);
        if (m.ok === false) state.ack = false;
        else if (m.nextSeq === undefined || m.nextSeq >= totalChunks) state.ack = true;
        this.notify();
      }
    });
    const startedAt = Date.now();
    const chunkOf = (s: number): Uint8Array => data.subarray(s * chunkSize, Math.min((s + 1) * chunkSize, data.length));
    try {
      tx.sendStart(transferId, 0, params.filename, totalChunks, data.length, params.mimeType);
      await this.pause();
      if (!tcp) {
        // UDP 档：定速广播，丢了靠对端 RETRANSMIT 事后补
        for (let s = 0; s < totalChunks; s++) {
          if (session.send !== state) throw new Error('发送已取消');
          tx.sendChunk(transferId, 0, s, totalChunks, chunkOf(s));
          progress.sentChunks = s + 1;
          this.speedOf(progress, startedAt, chunkSize);
          this.notify();
          await this.pause();
        }
      } else {
        // TCP 档：滑窗推进——每发 W 块停等累积确认，超时重发未确认窗（≤MAX_RESEND_ROUNDS）
        let base = 0;
        let rounds = 0;
        while (base < totalChunks) {
          if (session.send !== state) throw new Error('发送已取消');
          const windowEnd = Math.min(base + windowSize, totalChunks);
          for (let s = base; s < windowEnd; s++) {
            tx.sendChunk(transferId, 0, s, totalChunks, chunkOf(s));
            if (progress.sentChunks < s + 1) progress.sentChunks = s + 1;
            this.speedOf(progress, startedAt, chunkSize);
            this.notify();
            await this.pause();
          }
          // 等本窗累积确认
          const deadline = Date.now() + this.ackWindowMs;
          while ((state.ackedThrough ?? 0) < windowEnd && Date.now() < deadline) {
            if (session.send !== state) throw new Error('发送已取消');
            await this.pause();
          }
          if ((state.ackedThrough ?? 0) >= windowEnd) {
            base = Math.max(base, state.ackedThrough!);
            rounds = 0;
          } else if (++rounds > MAX_RESEND_ROUNDS) {
            throw new Error(`窗口确认超时（重试 ${MAX_RESEND_ROUNDS} 轮）`);
          }
        }
      }
      tx.sendEnd(transferId, 0, data);
      await this.pause();
      tx.sendDone(transferId, 1);
      await this.pause();
      tx.sendDone(transferId, 1);
      await this.pause();
      tx.sendDone(transferId, 1);
      if (tcp) {
        // TCP 档：滑窗全程确认过 = done（confirmed）；收尾回执仍等窗
        const ackDeadline = Date.now() + this.ackWindowMs;
        while (state.ack === undefined && Date.now() < ackDeadline) {
          if (session.send !== state) throw new Error('发送已取消');
          await this.pause();
        }
        if (state.ack === false) {
          progress.status = 'failed';
          progress.error = '对端校验失败（收到 failed 回执）';
          record.status = 'failed';
        } else {
          progress.acknowledged = state.ack === true;
          progress.status = 'done';
          record.status = 'done';
        }
      } else {
        // UDP 档：广播语义，发完即 done；收尾回执等到就标记，等不到不降级
        const ackDeadline = Date.now() + this.ackWindowMs;
        while (state.ack === undefined && Date.now() < ackDeadline) {
          if (session.send !== state) throw new Error('发送已取消');
          await this.pause();
        }
        if (state.ack === false) {
          progress.status = 'failed';
          progress.error = '对端校验失败（收到 failed 回执）';
          record.status = 'failed';
        } else {
          progress.acknowledged = state.ack === true;
          progress.status = 'done';
          record.status = 'done';
        }
      }
    } catch (err) {
      progress.status = 'failed';
      progress.error = err instanceof Error ? err.message : String(err);
      record.status = 'failed';
    }
    clearInterval(state.readerTimer);
    if (session.send === state) session.send = null;
    if (tcp) progress.ackedThrough = state.ackedThrough;
    this.notify();
    return progress;
  }

  private speedOf(progress: TransferProgress, startedAt: number, chunkSize: number): void {
    const elapsed = (Date.now() - startedAt) / 1000;
    progress.bytesPerSecond = elapsed > 0.05 ? Math.round((progress.sentChunks * chunkSize) / elapsed) : undefined;
  }

  cancelSend(mediumId: string): void {
    const session = this.sessions.get(mediumId);
    if (!session?.send) return;
    session.send.record.status = 'failed';
    clearInterval(session.send.readerTimer);
    session.send = null;
    this.notify();
  }

  /** 手动重发：从缓存记录第 fromSeq 块起重发到尾（END/DONE 收尾）。 */
  async resend(mediumId: string, transferId: string, fromSeq: number): Promise<void> {
    const session = this.sessionOf(mediumId);
    const record = this.history.get(transferId);
    if (!record || record.mediumId !== mediumId) throw new Error('重发记录不存在（已过缓存期）');
    if (session.send) throw new Error('该通路发送进行中');
    await this.resendInternal(session, record, Math.max(0, fromSeq));
  }

  private async resendInternal(session: MediumSession, record: SendRecord, fromSeq: number): Promise<void> {
    if (record.status === 'sending') return; // 主发送循环还在跑，自动重发只认收尾后的请求
    if (session.send) return; // 通路忙（另一轮重发在跑）
    if (record === (this.sessions.get(record.mediumId)?.send?.record ?? null)) return;
    const active = this.sessions.get(record.mediumId)?.send;
    if (active && active.resendRounds >= MAX_RESEND_ROUNDS) return;
    if (active) active.resendRounds++;
    const clip = await session.medium.create({ dir: session.dir });
    const tx = new ScpTransport({ clipboard: clip, mode: record.mode });
    record.status = 'sending';
    this.notify();
    try {
      for (let s = fromSeq; s < record.totalChunks; s++) {
        tx.sendChunk(record.transferId, 0, s, record.totalChunks, record.data.subarray(s * record.chunkSize, Math.min((s + 1) * record.chunkSize, record.data.length)));
        await this.pause();
      }
      tx.sendEnd(record.transferId, 0, record.data);
      await this.pause();
      tx.sendDone(record.transferId, 1);
      record.status = 'done';
    } catch {
      record.status = 'failed';
    }
    this.notify();
  }

  private remember(record: SendRecord): void {
    this.history.set(record.transferId, record);
    if (this.history.size > MAX_HISTORY) {
      const oldest = [...this.history.values()].sort((a, b) => a.at - b.at)[0];
      if (oldest) this.history.delete(oldest.transferId);
    }
  }

  private async pause(): Promise<void> {
    await new Promise((r) => setTimeout(r, SEND_INTERVAL_MS));
  }

  // ---- 接收（每介质一个监听闸）----

  startListening(mediumId: string, mode: 'SCP' | 'USCP' = 'SCP', dir?: string): void {
    const session = this.sessionOf(mediumId, dir);
    if (session.receive) throw new Error('该通路已有监听在跑（一种通路只开一个）');
    const clip = session.medium.create({ dir: session.dir });
    void Promise.resolve(clip).then((board) => {
      const receiver = new ScpReceiver({
        onChunk: (transferId, fileIndex, _seqNum, contiguousUpTo) => {
          // TCP 档逐块累积确认（对端滑窗据此推进）；UDP 档对端不读、写了也无妨
          void board.writeText(buildAckMessage(transferId, fileIndex, true, mode, contiguousUpTo)).catch(() => {});
        },
        onFileComplete: (file, data) => {
          const key = `${file.transferId}:${file.fileIndex}`;
          state.data.set(key, data);
          this.syncFile(state, file);
          this.notify();
        },
        onFileFailed: (file, reason) => {
          this.syncFile(state, file);
          state.lastError = reason;
          this.notify();
        },
        onRetransmitNeeded: (transferId, fileIndex, missing) => {
          void board
            .writeText(`::${mode}::RETRANSMIT::${transferId}::${fileIndex}::${missing[0] ?? 0}`)
            .catch(() => {});
        },
        onAckSend: (transferId, fileIndex, ok) => {
          void board.writeText(buildAckMessage(transferId, fileIndex, ok, mode)).catch(() => {});
        },
      });
      const tx = new ScpTransport({ clipboard: board, mode });
      const state: ReceiveState = {
        mediumId,
        tx,
        timer: setInterval(() => void tx.tick().catch(() => {}), RECEIVE_TICK_MS),
        receiver,
        files: new Map(),
        data: new Map(),
      };
      tx.onFrame((f) => receiver.pushFrame(f));
      session.receive = state;
      this.notify();
    });
  }

  stopListening(mediumId: string): void {
    const session = this.sessions.get(mediumId);
    if (!session?.receive) return;
    clearInterval(session.receive.timer);
    session.receive = null;
    this.notify();
  }

  private syncFile(state: ReceiveState, file: ScpFileState): void {
    const key = `${file.transferId}:${file.fileIndex}`;
    const missing: number[] = [];
    for (let s = 0; s < file.totalChunks; s++) {
      if (!file.chunks.has(s)) missing.push(s);
    }
    state.files.set(key, {
      mediumId: state.mediumId,
      transferId: file.transferId,
      fileIndex: file.fileIndex,
      filename: file.filename,
      fileSize: file.fileSize,
      mimeType: file.mimeType,
      status: file.status,
      receivedChunks: file.chunks.size,
      totalChunks: file.totalChunks,
      missingSeqs: missing,
      error: state.files.get(key)?.error,
    });
  }

  // ---- 快照 ----

  snapshot(): {
    mediums: Array<{
      id: string;
      label: string;
      listening: boolean;
      sending: boolean;
      dir?: string;
      sendProgress: TransferProgress | null;
    }>;
    files: ReceivedFile[];
    history: Array<{ transferId: string; mediumId: string; filename: string; totalChunks: number; status: SendRecord['status']; at: number }>;
    completed: Array<{ key: string; mediumId: string; filename: string; mimeType: string; dataBase64: string; size: number }>;
  } {
    const files: ReceivedFile[] = [];
    const completed: Array<{ key: string; mediumId: string; filename: string; mimeType: string; dataBase64: string; size: number }> = [];
    for (const session of this.sessions.values()) {
      const state = session.receive;
      if (state) {
        files.push(...state.files.values());
        for (const [key, file] of state.files) {
          if (file.status === 'complete') {
            const data = state.data.get(key);
            if (data) {
              completed.push({
                key,
                mediumId: state.mediumId,
                filename: file.filename,
                mimeType: file.mimeType,
                dataBase64: Buffer.from(data).toString('base64'),
                size: data.length,
              });
              state.data.delete(key);
            }
          }
        }
      }
    }
    return {
      mediums: this.mediums.map((m) => {
        const session = this.sessions.get(m.id);
        return {
          id: m.id,
          label: m.label,
          listening: session?.receive != null,
          sending: session?.send != null,
          dir: session?.dir,
          sendProgress: session?.send?.progress ?? null,
        };
      }),
      files,
      history: [...this.history.values()]
        .sort((a, b) => b.at - a.at)
        .map(({ transferId, mediumId, filename, totalChunks, status, at }) => ({ transferId, mediumId, filename, totalChunks, status, at })),
      completed,
    };
  }
}

function defaultFolderDir(): string {
  return path.join(dataRoots().data, 'clipboard-transfer');
}

// ---- 插件介质扩展点（⑧）装载：插件入口模块 → TransferMedium ----

interface PluginMediumModule {
  default?: { create(options?: { dir?: string }): unknown };
}

export interface PluginMediumSource {
  key: string;
  label: string;
  /** 插件入口模块绝对路径（loader 已做目录越界校验）。 */
  entry: string;
  config: Record<string, unknown>;
}

/** 插件介质 → TransferMedium：动态 import（模块缓存破除防热重载拿旧码）+ factory 包装。 */
function pluginMediumOf(src: PluginMediumSource): TransferMedium {
  return {
    id: src.key,
    label: src.label,
    create: (options) =>
      import(`${pathToFileURL(src.entry).href}?t=${Date.now()}`).then((mod: PluginMediumModule) => {
        const factory = mod.default;
        if (!factory || typeof factory.create !== 'function') {
          throw new Error(`${src.entry} 的 default 导出缺少 create 函数`);
        }
        return factory.create({ ...src.config, dir: options?.dir }) as never;
      }),
  };
}

/**
 * daemon 单例：介质注册表在此登记（内置两项 + 插件介质经此挂进）。
 * 新内置通路 = 加一项；插件通路 = weave-plugin.json 声明 transferMediums。
 */
export const clipboardTransferService = new ClipboardTransferService([
  { id: 'clipboard', label: '系统剪贴板', create: () => new PowerShellClipboard() },
  { id: 'folder', label: '共享文件夹', create: (o) => new FolderClipboard(o?.dir ?? defaultFolderDir()) },
]);

/**
 * 把插件介质登记进服务（loader 装载完成后调用一次；再调 = 全量替换插件段，
 * 内置两项不动——重载场景插件消失即被摘除）。
 */
export function registerPluginTransferMediums(mediums: PluginMediumSource[]): void {
  const kept = clipboardTransferService.mediumsOf().filter((m) => !m.id.includes(':'));
  const pluginMedia = mediums.map(pluginMediumOf);
  clipboardTransferService.replaceMediums([...kept, ...pluginMedia]);
}
