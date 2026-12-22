import { openSync, readSync, closeSync, statSync } from 'node:fs';
import type { HookEventBus } from '../hooks/bus.js';
import type { NarrationSurface, NarrationText, RecapSurface, SessionRecap } from '@weavecode/harness';
import { getNarrationCursorsPath } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';

/**
 * 旁白增量监视器：宿主写转录没有 hook 事件照会，但**每条 hook 事件本身就是
 * 「转录刚被写过」的信号**（同一轮里宿主先写转录再发 hook）。订阅 hookBus 的
 * `event.ingested`，per-session debounce 聚合突发，然后**字节游标增量读**转录
 * ——只碰新增字节，半行存 carry，新段经 `narration.updated` 帧广播（读一次
 * 服务所有标签页，web 零轮询）。
 *
 * 游标落盘（cache 档 JSON）：daemon 重启后从盘上恢复（carry 不落——重启那一拍
 * 尾部半行重读整行是 parser 幂等的）；路径变了 / 文件被截断仍作废重读，全量
 * 扫描只在真的对不上时发生。
 */

/** 同一会话突发事件的聚合窗：宿主一轮里事件一票接一票，每票都读就失去增量意义。 */
const DEBOUNCE_MS = 500;
/** 单会话游标态。 */
interface Cursor {
  /** 已消费的字节数。 */
  offset: number;
  /** 尾部不完整的半行（等下一拍补齐再 parse）。 */
  carry: string;
  /** 转录路径变了（压缩重建 / resume 换文件）→ 游标作废重读。 */
  path: string;
  /** 状态化行文法（claude 的轮次继承跨拍延续）；换文件作废重建。 */
  parser?: ((line: string) => NarrationText | null) | null;
}

/** 广播出去的一帧。 */
export interface NarrationUpdatedFrame {
  kind: 'narration.updated';
  sessionId: string;
  /** 本拍新认出的段（时间序）。 */
  segs: NarrationText[];
  at: string;
}

export interface RecapUpdatedFrame {
  kind: 'recap.updated';
  sessionId: string;
  recap: SessionRecap;
  at: string;
}

export class NarrationWatcher {
  private readonly cursors = new Map<string, Cursor>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private off: (() => void) | null = null;

  constructor(
    private readonly bus: HookEventBus,
    private readonly surfaceOf: (harness: string) => NarrationSurface | null,
    private readonly pathOf: (sessionId: string) => string | null,
    private readonly harnessOf: (sessionId: string) => string | null,
    private readonly recapSurfaceOf: (harness: string) => RecapSurface | null = () => null,
  ) {
    const loaded = readJsonLedger<Record<string, Cursor>>(getNarrationCursorsPath());
    if (loaded && typeof loaded === 'object') {
      for (const [sessionId, cur] of Object.entries(loaded)) {
        if (cur && typeof cur.offset === 'number' && typeof cur.path === 'string' && typeof cur.carry === 'string') {
          this.cursors.set(sessionId, cur);
        }
      }
    }
  }

  /** 游标账落盘（offset+path；失败静默——丢了退全量重读）。 */
  private persistCursors(): void {
    writeJsonLedger(getNarrationCursorsPath(), Object.fromEntries(this.cursors));
  }

  /** 挂上 hookBus（daemon 装配时调一次）。 */
  start(): void {
    if (this.off) return;
    this.off = this.bus.subscribe((message) => {
      if (message.kind !== 'event.ingested' || !message.sessionId) return;
      this.schedule(message.sessionId);
    });
  }

  stop(): void {
    this.off?.();
    this.off = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private schedule(sessionId: string): void {
    const hit = this.timers.get(sessionId);
    if (hit) return; // 已有一拍在等：聚合
    this.timers.set(
      sessionId,
      setTimeout(() => {
        this.timers.delete(sessionId);
        void this.pump(sessionId);
      }, DEBOUNCE_MS),
    );
  }

  /** 测试口：跳过 debounce 直接泵一次（装配不变）。 */
  pumpForTest(sessionId = 'test'): Promise<void> {
    return this.pump(sessionId);
  }

  /** 状态化行文法：面自行提供工厂（claude 的轮次继承跨拍延续），缺省用无状态 lineParser。 */
  private statefulParser(surface: NarrationSurface | null): ((line: string) => NarrationText | null) | null {
    if (!surface) return null;
    return surface.createLineParser?.() ?? surface.lineParser ?? null;
  }

  /** 一拍：增量读该会话转录的新增字节，新段与 recap 广播。 */
  private async pump(sessionId: string): Promise<void> {
    const harness = this.harnessOf(sessionId);
    const surface = harness ? this.surfaceOf(harness) : null;
    const recapSurface = harness ? this.recapSurfaceOf(harness) : null;
    const path = this.pathOf(sessionId);
    if ((!surface || (!surface.createLineParser && !surface.lineParser)) && !recapSurface?.lineParser) return;
    if (!path) return;
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      if (this.cursors.delete(sessionId)) this.persistCursors(); // 文件没了（清理/换文件）：游标作废
      return;
    }
    const cur = this.cursors.get(sessionId);
    // 首拍 / 路径变了 / 文件被截断重写：游标作废，全量重读重建（append-only 转录
    // 的代价 = 一次全量扫描，与 web 初载同价；不广播历史段——web 初载自己拉）。
    if (!cur || cur.path !== path || size < cur.offset) {
      this.cursors.set(sessionId, {
        offset: size,
        carry: '',
        path,
        parser: this.statefulParser(surface),
      });
      this.persistCursors();
      return;
    }
    if (size === cur.offset) return; // 没有新字节
    let text: string;
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch {
      return; // stat 过了仍打不开（权限/杀软瞬时锁）：这拍放弃，游标不动
    }
    try {
      const buf = Buffer.alloc(size - cur.offset);
      readSync(fd, buf, 0, buf.length, cur.offset);
      text = buf.toString('utf8');
    } catch {
      return;
    } finally {
      closeSync(fd);
    }
    const lines = (cur.carry + text).split('\n');
    cur.carry = lines.pop() ?? ''; // 尾段是半行（宿主写到一半），留给下一拍
    cur.offset = size;
    this.persistCursors();
    const segs: NarrationText[] = [];
    const parser = cur.parser ?? this.statefulParser(surface);
    const recapParser = recapSurface?.lineParser ?? null;
    let recap: SessionRecap | null = null;
    for (const line of lines) {
      if (parser) {
        const seg = parser(line);
        if (seg) segs.push(seg);
      }
      if (recapParser) {
        const next = recapParser(line);
        if (next) recap = next;
      }
    }
    if (segs.length > 0) {
      this.bus.emit({
        kind: 'narration.updated',
        sessionId,
        segs,
        at: new Date().toISOString(),
      } satisfies NarrationUpdatedFrame);
    }
    if (recap) {
      this.bus.emit({
        kind: 'recap.updated',
        sessionId,
        recap,
        at: new Date().toISOString(),
      } satisfies RecapUpdatedFrame);
    }
  }
}
