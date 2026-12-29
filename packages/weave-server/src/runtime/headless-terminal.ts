import { execFileSync } from 'node:child_process';
import type { PromptTerminal } from '../hooks/message-deliverer.js';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from '../daemon/opener/shared.js';
import type { RuntimeSupervisor } from './supervisor.js';
import type { AgentInstanceRepository } from '../repositories/agent-instances.js';
import type { TerminalGateway } from './terminal/session-gateway.js';

/** 单枪 stdin 上限（ConPTY 输入缓冲实测安全边界内；1083 字符整包会截头）。 */
export const STDIN_CHUNK_BYTES = 512;
/** 块间让拍：pty 消化输入（ConPTY 环形缓冲翻转窗口）。 */
export const STDIN_CHUNK_GAP_MS = 25;
/** CR 前回显自验的正文尾片段长度（剥空白比对；太长易被折叠摘要吃掉）。 */
export const ECHO_PROBE_TAIL_CHARS = 40;
/** 回显自验窗口（实测回显 ~750ms；窗给足宿主慢拍，超窗按旧口径盲发）。 */
export const ECHO_PROBE_WINDOW_MS = 4_000;
/** 回显轮询间隔。 */
export const ECHO_PROBE_POLL_MS = 150;
/** 带图粘贴键（legacy alt+v；claude terminalImagePaste 声明同值）。 */
export const IMAGE_PASTE_KEY_SEQUENCE = '\x1bv';
/** 占位符落位等待窗（宿主粘贴 job 实测 1–3s；超窗照发，交给提交探针兜底）。 */
export const IMAGE_PASTE_WINDOW_MS = 8_000;
/** 占位符轮询间隔。 */
export const IMAGE_PASTE_POLL_MS = 200;

/** 按 UTF-8 字节切（不劈代理对/多字节序列；与 wezterm 后端 chunkByUtf8Bytes 同语义）。 */
export function chunkByUtf8Bytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = start;
    let bytes = 0;
    while (end < text.length) {
      const code = text.codePointAt(end)!;
      const width = code > 0xffff ? 4 : code > 0x7f ? (code > 0x7ff ? 3 : 2) : 1;
      if (bytes + width > maxBytes) break;
      bytes += width;
      end += code > 0xffff ? 2 : 1;
    }
    if (end === start) end = start + 1; // 单字符超上限（不可能，防御）
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * headless 实例的层② 终端通道（B1 收尾，agent-runtime-host-design.md §5.2）：
 * 实现 PromptTerminal——pane id = instanceId，sendText/sendKeys 即 Host stdin。
 * 既有层序与能力矩阵零改动（MessageDeliverer 只多一个供给者）。
 *
 * instanceId 形 pane id 不与任何 TerminalBackend 的表示法冲突（wezterm 三段 /
 * wt:pid / konsole:svc|path / iterm:tid），ownsPaneId 判据据此永真。
 */
export class HeadlessTerminal implements PromptTerminal {
  constructor(
    private readonly supervisor: RuntimeSupervisor,
    private readonly repo: AgentInstanceRepository,
    private readonly gateway?: TerminalGateway,
    private readonly clipboard: (text: string) => void = setClipboard,
    private readonly imagePasteWindowMs: number = IMAGE_PASTE_WINDOW_MS,
  ) {}

  /** Host 在线 = 通道可用（headless 实例能不能投还要看实例本身活着）。 */
  available(): boolean {
    return this.supervisor.connected;
  }

  /** 活实例清单（标题/工作目录照 DB 行填；无 pane 概念的枚举语义）。 */
  async listPanes(): Promise<Array<{ id: string; title: string | null; cwd: string | null }>> {
    return this.repo
      .listHeadless()
      .filter((row) => row.status === 'running' || row.status === 'starting')
      .map((row) => ({
        id: row.id,
        title: row.harnessSessionId ?? null,
        cwd: row.workingDirectory,
      }));
  }

  /** hook 旁路上报的 env → instance pane：headless 实例注入 WEAVE_INSTANCE_ID。 */
  async locatePane(env: Record<string, string>): Promise<string | null> {
    const id = env.WEAVE_INSTANCE_ID;
    if (!id) return null;
    const row = this.repo.get(id);
    if (!row || row.status === 'exited' || row.status === 'failed') return null;
    return id;
  }

  /** prompt 原文 + 提交键（等同既有 sendText 语义：一次粘贴 + CR）。粘贴语义必须
   *  手工包 bracketed paste——外部后端靠终端（wezterm send-text 自带包装），Host
   *  stdin 是裸字节，不包的话宿主把正文当逐字敲入、粘贴处理器不触发（带图路径
   *  不再转 `[Image #N]` + image block，2026-11-22 实测回归）。
   *
   * **大文本分块**（2026-11-25 实测定案）：一次性把 1KB+ 的 paste 写进 node-pty
   * （ConPTY）会截头——bswmanager 1083 字符的正文只剩尾部 251 字节 ×2（两截断点
   * 都在词中：`Resu|lt;`），ConPTY 输入缓冲翻丢前段。与外部 wezterm 后端的
   * 16KB 分块同款：按 UTF-8 字节切块、每块间让一拍（pty 消化输入），paste 标记
   * 各自成枪——宿主看到的仍是一次粘贴。
   *
   * **CR 前回显自验**（2026-11-29 根治，取代盲等 25ms）：宿主消化 paste 会把正文
   * 回显进输出流（实测 ~750ms）——轮询 ring 找正文尾片段（剥空白比对，折行/装饰
   * 无差），找到 = 宿主已把 paste 收进输入框，此刻发 CR 才不会被吞；超窗（回显
   * 形态未知/通道关了）按旧口径盲发一次，交给未回执闸兜底。 */
  async sendText(paneId: string, text: string): Promise<void> {
    if (text) await this.pasteBracketedText(paneId, text);
    await this.supervisor.sendStdin(paneId, '\r');
  }

  private async pasteBracketedText(
    paneId: string,
    text: string,
    echoSource: string = text,
  ): Promise<void> {
    const tail = echoSource.replace(/\s+/g, '').slice(-ECHO_PROBE_TAIL_CHARS);
    await this.supervisor.sendStdin(paneId, BRACKETED_PASTE_START);
    for (const chunk of chunkByUtf8Bytes(text, STDIN_CHUNK_BYTES)) {
      await this.supervisor.sendStdin(paneId, chunk);
      await sleep(STDIN_CHUNK_GAP_MS);
    }
    await this.supervisor.sendStdin(paneId, BRACKETED_PASTE_END);
    await this.awaitPasteEcho(paneId, tail);
  }

  /** 轮询输出流等宿主回显 paste 正文尾（剥空白包含比对）；找到即返回。
   *  不阻塞主流程：超窗只意味着「看不到证据」，CR 照发（与旧行为等价）。 */
  private async awaitPasteEcho(paneId: string, tail: string): Promise<void> {
    if (!tail) return;
    const deadline = Date.now() + ECHO_PROBE_WINDOW_MS;
    await sleep(STDIN_CHUNK_GAP_MS);
    while (Date.now() < deadline) {
      const raw = this.gateway?.tailText(paneId);
      if (raw && raw.replace(/\s+/g, '').includes(tail)) return;
      await sleep(ECHO_PROBE_POLL_MS);
    }
  }

  /** 裸键序（中断 ESC / 作答键原子）——不经粘贴语义，原样进 stdin。 */
  async sendKeys(paneId: string, keys: string): Promise<void> {
    await this.supervisor.sendStdin(paneId, keys);
  }

  /**
   * 带图投递（attach.terminalImagePaste 声明的通道，2026-12-04 实测定案）：宿主
   * 只认「剪贴板 + 粘贴键」进图片——alt+v 后宿主读剪贴板、把图写进自己的临时
   * images/N.png、输入框变 `[Image #N]` 占位；路径文本无论 bracketed paste 还是
   * 逐字敲入都只是普通文本，转换管线不跑（probe-2/3/4 三路实证）。逐张
   * 「Set-Clipboard → 粘贴键」后**轮询屏面等占位符落位**（宿主消化是异步 job，
   * 固定 sleep 撞不上它的节奏——20:47 实测 1s 后发正文，正文先被提交、占位符
   * 滞留输入框成了下一条的开头）；正文与 CR 走既有粘贴链（echo 自验照用）。
   */
  async pasteImages(
    paneId: string,
    images: readonly { path: string; mediaType: string; name: string }[],
    text: string,
  ): Promise<void> {
    const base = this.countPlaceholders(paneId);
    let clipboardOk = true;
    for (let i = 0; i < images.length; i++) {
      this.clipboard(images[i]!.path);
      await this.supervisor.sendStdin(paneId, IMAGE_PASTE_KEY_SEQUENCE);
      if (!(await this.awaitPlaceholder(paneId, base + i + 1))) {
        clipboardOk = false;
        break;
      }
    }
    if (!clipboardOk) {
      // alt+v 失败时宿主会把路径贴成普通文本；清掉输入框后走 bracketed paste
      // 路径行（2.1.337 起宿主会把粘贴里的图片路径行转成占位 + image block）。
      await this.supervisor.sendStdin(paneId, '\x15');
      await sleep(STDIN_CHUNK_GAP_MS);
      const fallback = `${[...images.map((i) => i.path), ...(text ? [text] : [])].join('\n')}\n`;
      await this.pasteBracketedText(paneId, fallback, text);
      await this.awaitPlaceholder(paneId, base + images.length);
    } else if (text) {
      await this.pasteBracketedText(paneId, text);
    }
    await this.supervisor.sendStdin(paneId, '\r');
  }

  /** 屏面上现有 `[Image #N]` 记号数（剥 ANSI 纯文本；ring 空 = 0）。 */
  private countPlaceholders(paneId: string): number {
    const raw = this.gateway?.tailText(paneId);
    if (!raw) return 0;
    return (stripAnsi(raw).match(/\[Image #\d+\]/g) ?? []).length;
  }

  /** 等屏面占位符数涨到 want（宿主粘贴 job 落位的正面证据）；超窗照发正文。 */
  private async awaitPlaceholder(paneId: string, want: number): Promise<boolean> {
    const deadline = Date.now() + this.imagePasteWindowMs;
    while (Date.now() < deadline) {
      if (this.countPlaceholders(paneId) >= want) return true;
      await sleep(IMAGE_PASTE_POLL_MS);
    }
    return this.countPlaceholders(paneId) >= want;
  }

  /**
   * 读屏（中断确认 / 提交探针 / rewind 面板判据用）= Gateway ring 尾部原始输出
   * 剥 ANSI 后的纯文本（外部后端 capture-pane 同口径）。ring 空（daemon 刚重启 /
   * 无输出）→ null——读不到 ≠ 事实，判据侧自会「不动作」，绝不猜。
   * 控制序列里 CR 是换行语义（TUI 整屏重绘流里 LF 只进 scrollback），对齐外部
   * 后端读屏按行给文本的形态。
   */
  async getPaneText(paneId: string): Promise<string | null> {
    const raw = this.gateway?.tailText(paneId);
    if (!raw) return null;
    return stripAnsi(raw).replace(/\r\n?/g, '\n');
  }

  /** 关掉实例（会话收尾）——温和 kill，落库走 daemon 事件泵。 */
  async closePane(paneId: string): Promise<void> {
    await this.supervisor.killInstance(paneId).catch(() => {});
  }
}

/** CSI/OSC/控制序列剥除（读屏判据只吃可见文本；与外部后端 capture-pane 同口径）。 */
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** 剪贴板=文本（PowerShell；headless 实例与 daemon 同机才有意义，失败即抛）。 */
function setClipboard(text: string): void {
  // 单引号内容把 ' 翻倍即转义（PowerShell 字面量规则；路径不含它，防御即可）
  const value = `'${text.replace(/'/g, "''")}'`;
  execFileSync('powershell', ['-NoProfile', '-Command', `Set-Clipboard -Value ${value}`], { timeout: 5_000 });
}
