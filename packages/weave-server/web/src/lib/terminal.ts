/**
 * 终端流 WebSocket 客户端（B4，CLAUDE.md §9 唯一 WS 例外的前端实现）：
 * `/terminals/ws` 的 NDJSON 协议（attach / terminal.output / gap / lease.*）。
 * 唯一客户端——别的组件不得再 new WebSocket。
 */

export type TerminalFrame =
  | { type: 'attached'; instanceId: string; lastSequence: number; mode: string }
  | { type: 'terminal.output'; instanceId: string; sequence: number; data: string }
  | { type: 'terminal.gap'; instanceId: string; after?: number; until?: number; reason?: 'replay-unsupported' }
  | { type: 'terminal.resize'; instanceId: string; sequence: number; cols: number; rows: number }
  | { type: 'lease.granted'; instanceId: string; leaseId: string; expiresAt: number }
  | { type: 'lease.denied'; instanceId: string }
  | { type: 'lease.released'; instanceId: string }
  | { type: 'instance.exited'; instanceId: string; exitCode?: number }
  | { type: 'error'; error: string; fatal?: boolean };

/** 剥掉一段重绘帧里的控制序列后的各行文本（行尾空白裁掉）。 */
const frameRows = (frame: string): string[] =>
  frame
    .split('\r\n')
    .map((line) => line.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\s+$/, ''));

/**
 * ConPTY 的整屏重绘不带动终端滚动：滚出可见屏的行不进回滚缓冲（实测一次上移 95 行，
 * 下行流里只有一帧从首行起的整屏重绘，上翻无物可看）。整屏重绘帧写入前先认「整屏
 * 内容上移了 k 行」，是就先在屏底补 k 个换行——离开可见屏的 k 行经终端自身的滚动落进
 * 回滚缓冲，紧随的整屏重绘再把可见屏盖回来。
 * 取批次里最后一个带满一屏行数的整屏重绘帧，与写前的可见屏比：新屏首几行（非空）与
 * 旧屏第 k 行起逐行相同即上移了 k 行。首行没变按没上移处理（各行内容相同时无从分辨）；
 * 批次里没有完整帧就等下一批——比的是写前的屏，跨批的上移照样认得。离开的行已在回滚
 * 缓冲末尾的不重复归档（ConPTY 把屏高涨落——输入框多一行少一行——又折了回去）。
 */
export function keepScrolledOff(data: string, view: () => { archived: readonly string[]; screen: readonly string[] }): string {
  const parts = data.split('\x1b[H');
  if (parts.length < 2) return data;
  const { archived, screen: lines } = view();
  const n = lines.length;
  let rows: string[] = [];
  for (const part of parts.slice(1)) {
    const candidate = frameRows(part);
    if (candidate.length >= n) rows = candidate;
  }
  if (rows.length < n) return data;
  for (let k = 0; k < n - 1; k++) {
    const depth = Math.min(n - k, 3);
    let same = true;
    for (let j = 0; j < depth; j++) {
      if (rows[j] === '' || rows[j] !== lines[k + j]) {
        same = false;
        break;
      }
    }
    if (!same) continue;
    if (k === 0) return data;
    const tail = archived.slice(-k);
    if (tail.length === k && tail.every((line, j) => line === lines[j])) return data;
    return `\x1b[${n};1H` + '\n'.repeat(k) + data;
  }
  return data;
}

export interface TerminalClientCallbacks {
  onFrame: (frame: TerminalFrame) => void;
  /** 连接断开（重连由本客户端负责，带 lastSequence）。 */
  onDisconnect?: () => void;
  onReconnect?: () => void;
}

export class TerminalClient {
  private ws: WebSocket | null = null;
  private lastSequence: number | undefined;
  private closedByUser = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private leaseId: string | null = null;
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  /** attach 报给网关的视口几何（setDimensions 后连接即带真值，缺省 80×24）。 */
  private cols = 80;
  private rows = 24;

  constructor(
    private readonly instanceId: string,
    private readonly mode: 'readonly' | 'interactive',
    private readonly cb: TerminalClientCallbacks,
  ) {}

  /** 连接前声明视口几何：网关在 attach 时按它对齐 PTY（readonly 观察者没有
   *  Lease 发不了 resize，只有这条路能把真尺寸带过去）。 */
  setDimensions(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) {
      this.cols = cols;
      this.rows = rows;
    }
  }

  connect(): void {
    this.closedByUser = false;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const wasReconnect = this.lastSequence !== undefined;
    const ws = new WebSocket(`${proto}://${location.host}/terminals/ws`);
    this.ws = ws;
    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          type: 'attach',
          instanceId: this.instanceId,
          lastSequence: this.lastSequence,
          mode: this.mode,
          cols: this.cols,
          rows: this.rows,
        }),
      );
      if (this.mode === 'interactive') this.requestControl();
      if (wasReconnect) this.cb.onReconnect?.();
    });
    ws.addEventListener('message', (e) => {
      let frame: TerminalFrame;
      try {
        frame = JSON.parse(String(e.data)) as TerminalFrame;
      } catch {
        return;
      }
      if (frame.type === 'terminal.output' && typeof frame.sequence === 'number') {
        this.lastSequence = frame.sequence;
      }
      // 终态：实例退出 / Host 不再报它——重连无意义，先回调再停摆关流。
      if (frame.type === 'instance.exited' || (frame.type === 'error' && frame.fatal)) {
        this.cb.onFrame(frame);
        this.gone();
        return;
      }
      this.cb.onFrame(frame);
    });
    ws.addEventListener('close', () => {
      this.stopLeaseHeartbeat();
      if (this.closedByUser) return;
      this.cb.onDisconnect?.();
      // 重连（指数退避封顶 5s）
      const delay = Math.min(500 * (this.reconnectAttempts++ + 1), 5000);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private reconnectAttempts = 0;

  send(msg: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** 申请写权；获批后自动心跳。 */
  requestControl(): void {
    this.send({ type: 'request_control', instanceId: this.instanceId });
  }

  releaseControl(): void {
    this.send({ type: 'release', instanceId: this.instanceId });
    this.stopLeaseHeartbeat();
  }

  stdin(data: string): void {
    this.send({ type: 'stdin', instanceId: this.instanceId, data });
  }

  resize(cols: number, rows: number): void {
    this.send({ type: 'resize', instanceId: this.instanceId, cols, rows });
  }

  /** Lease 心跳（获批后调用；15s TTL，5s 一拍）。 */
  startLeaseHeartbeat(leaseId: string): void {
    this.stopLeaseHeartbeat();
    this.leaseId = leaseId;
    this.leaseTimer = setInterval(() => {
      this.send({ type: 'heartbeat', instanceId: this.instanceId, leaseId: this.leaseId });
    }, 5000);
  }

  private stopLeaseHeartbeat(): void {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = null;
    this.leaseId = null;
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.stopLeaseHeartbeat();
    this.send({ type: 'detach', instanceId: this.instanceId });
    this.ws?.close();
    this.ws = null;
  }

  /** 终态停摆：实例已退出/不存在，重连不会有用——停心跳与重连，关流。 */
  private gone(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.stopLeaseHeartbeat();
    this.ws?.close();
    this.ws = null;
  }
}
