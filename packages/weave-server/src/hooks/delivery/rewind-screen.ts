import type { RewindPickerSpec, RewindPickerView } from '@weavecode/harness';
import type { PromptTerminal } from './types.js';
import { sleep } from './keys.js';

/** 时序（测试可注入，缩短到毫秒级）。 */
export interface RewindTiming {
  /** 面板打开后最多等多久（宿主画面板 + 我们轮询读屏）。 */
  openTimeoutMs: number;
  /** 读屏轮询间隔。 */
  pollMs: number;
  /** 连打键的原子间隔（与作答同一量级：宿主会把握手当粘贴）。 */
  keyGapMs: number;
  /** 确认屏出现的最长等待（回车后宿主画下一屏）。 */
  confirmTimeoutMs: number;
  /** 回退落定（面板消失）的最长等待。 */
  settleTimeoutMs: number;
  /** 面板状态存活期：过期即当没开（用户可能已自己关掉）。 */
  panelTtlMs: number;
}

export const DEFAULT_TIMING: RewindTiming = {
  openTimeoutMs: 5_000,
  pollMs: 150,
  keyGapMs: 60,
  confirmTimeoutMs: 3_000,
  settleTimeoutMs: 20_000,
  panelTtlMs: 120_000,
};

/** 归一化（剥时间尾巴与空白）后比对两屏列表——只有完全一致才敢按索引打键。 */
export function sameView(a: RewindPickerView, b: RewindPickerView): boolean {
  if (a.moreAbove !== b.moreAbove || a.moreBelow !== b.moreBelow) return false;
  if (a.items.length !== b.items.length) return false;
  return a.items.every(
    (it, i) =>
      it.index === b.items[i]!.index &&
      it.text === b.items[i]!.text &&
      it.focused === b.items[i]!.focused,
  );
}

export const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** 读屏 / 等屏 / 收面板 / 清回填：回退面板的屏幕交互原语。 */
export class RewindScreen {
  constructor(private readonly timing: RewindTiming) {}

  async read(terminal: PromptTerminal, paneId: string): Promise<string | null> {
    try {
      return (await terminal.getPaneText?.(paneId)) ?? null;
    } catch {
      return null;
    }
  }

  /** 轮询读屏直到判据成立（`probe` 返回非空即止）。 */
  async waitFor<T>(
    read: () => Promise<string | null>,
    spec: RewindPickerSpec,
    probe: (screen: string) => T | null,
    timeoutMs: number,
  ): Promise<{ screen: string; prompt: string | null } | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(this.timing.pollMs);
      const screen = await read();
      if (!screen) continue;
      if (probe(screen) !== null) {
        return { screen, prompt: spec.confirmPrompt ? spec.confirmPrompt(screen) : null };
      }
    }
    return null;
  }

  /** 屏上还挂着回退面板（列表屏 / 确认屏 / 空面板）。 */
  panelOn(spec: RewindPickerSpec, screen: string): boolean {
    return spec.parseList(screen) !== null || spec.parseConfirm(screen) !== null || !!spec.emptyOf?.(screen);
  }

  /**
   * 把面板收干净。**确认屏上的一记 Esc 只退回列表屏**（活体实测），所以按屏面
   * 决定打几记：一直打到屏上没有面板为止。
   * 「读屏认不出面板」三种含义要分清：① 主屏（面板真关了）→ 停；② 半更新/交错
   * 重绘帧 → **不许当面板已关**（一记 Esc 都不打就收手 = 残留，2026-12-10 用户
   * 实测），等下一拍再判；超窗仍认不出 → cancel 只在面板刚被操作过时调用，
   * 保守打一记 Esc（Esc 打在面板上无害，打在主屏才有害——而主屏是认得出的）。
   */
  async dismiss(terminal: PromptTerminal, paneId: string, spec: RewindPickerSpec): Promise<void> {
    if (typeof terminal.getPaneText !== 'function') {
      await terminal.sendKeys(paneId, spec.keys.cancel).catch(() => {});
      return;
    }
    const read = () => this.read(terminal, paneId);
    const deadline = Date.now() + this.timing.confirmTimeoutMs;
    let sawPanel = false;
    let undecidableStreak = 0;
    while (Date.now() < deadline) {
      const screen = await read();
      const on = screen ? this.panelOn(spec, screen) : false;
      if (on) {
        sawPanel = true;
        undecidableStreak = 0;
        await terminal.sendKeys(paneId, spec.keys.cancel).catch(() => {});
        await sleep(this.timing.keyGapMs);
        continue;
      }
      if (screen !== null) {
        // 面板锚不在——分「可判定的主屏/busy 屏」（面板真关了：主屏认输入行文法、
        // busy 屏是回合在跑，Esc 会中断，都停）与「认不出的过渡帧」（等下一拍）。
        const decidable = !!spec.busyOf?.(screen) || spec.pendingInputOf?.(screen) != null;
        if (decidable) return;
      }
      // 认不出（半更新/交错帧）：等一拍再判
      undecidableStreak++;
      await sleep(this.timing.pollMs);
    }
    // 超窗仍不可判定：cancel 的调用场景面板刚被服务端开/操作过，残留概率远高于
    // 「面板早已不在」，补一记 Esc 收尾（主屏认得出时早返回了，不会误中断回合）。
    if (!sawPanel && undecidableStreak > 0) {
      await terminal.sendKeys(paneId, spec.keys.cancel).catch(() => {});
    }
  }

  /**
   * 清掉宿主回填进 TUI 输入框的那条原文（让回退在 web 端也有可见结果）。
   * **用 Ctrl+U 而不是 Ctrl+C**：Ctrl+C 在回合跑着时是中断、连按还可能退出会话，
   * 而 Ctrl+U 只清当前输入行。判据从严——屏上内容必须仍是那条原文（归一化后
   * 完全相同）且没有「回合在跑」的证据，否则一个字都不打（用户已经改了或正在打新内容）。
   */
  async clearRefill(
    terminal: PromptTerminal,
    paneId: string,
    spec: RewindPickerSpec,
    prompt: string,
    read: () => Promise<string | null>,
  ): Promise<boolean> {
    if (!spec.pendingInputOf || !spec.busyOf || typeof terminal.getPaneText !== 'function') return false;
    const want = norm(prompt);
    for (let i = 0; i < 4; i++) {
      const screen = await read();
      if (!screen || spec.busyOf(screen)) return false;
      if (spec.parseList(screen) || spec.parseConfirm(screen)) return false;
      const pending = spec.pendingInputOf(screen);
      if (pending === null) return false;
      if (!pending) return true;
      // 多行原文在屏上只剩首行（`pendingInputOf` 只取 `❯` 行），比对不上就不清
      if (norm(pending) !== want) return false;
      await terminal.sendKeys(paneId, spec.keys.clearInput).catch(() => {});
      await sleep(this.timing.keyGapMs);
    }
    const screen = await read();
    return !!screen && !spec.busyOf(screen) && spec.pendingInputOf(screen) === '';
  }

  /** 确认屏回显的原文比对（长文按宽度截断，故比前缀）。 */
  samePrompt(shown: string | null, want: string): boolean {
    const key = shown ? norm(shown).slice(0, 24) : '';
    return !key || norm(want).startsWith(key);
  }
}
