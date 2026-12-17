import type {
  RewindPickerOption,
  RewindPickerSpec,
  RewindPickerView,
  RewindPoint,
} from '@weavecode/harness';
import type { AnswerResult, PromptTerminal } from './types.js';
import { sleep } from './keys.js';
import {
  DEFAULT_TIMING,
  RewindScreen,
  norm,
  sameView,
  type RewindTiming,
} from './rewind-screen.js';

export type { RewindTiming } from './rewind-screen.js';

/**
 * `/rewind` 面板驱动：宿主把回退做成一个**只能读屏 + 打键**的模态界面
 * （列表屏 → 确认屏），故 weave 的流程是「开面板 → 读屏解析 → 按索引打 Up →
 * 回车 → 逐档选范围 → 回车」，每一步都以屏上文本为证据，**任何一步对不上就
 * 打 Esc 退出并如实报错**——回退会 fork 对话，落错点是不可逆的，绝不盲按。
 *
 * 状态只活在这个进程里（面板开着时用户还能在 TUI 里操作，故 commit 前必须
 * 重读屏比对；面板内容一变即拒绝并要求重开）。
 */

interface PanelState {
  paneId: string;
  /** **屏上**读到的结构（开面板那一刻；prepare 重读屏与它比对）。 */
  view: RewindPickerView;
  /** 转录驱动的条目全文（对账通过时才有）；null = 回落屏上数据。 */
  points: RewindPoint[] | null;
  at: number;
}

/** 已进确认屏：等用户从宿主给的选项里挑一项。 */
interface PreparedState {
  paneId: string;
  prompt: string;
  options: RewindPickerOption[];
  at: number;
}

export interface RewindDeps {
  /** 会话 → 可读屏可击键的 pane（与作答/中断同一条落点解析）。 */
  target(
    sessionId: string,
    action: string,
  ): Promise<
    { ok: true; terminal: PromptTerminal; paneId: string } | Extract<AnswerResult, { ok: false }>
  >;
  /** 该会话的回退面板文法（harness 能力面）；null = 这个 harness 没有驱动面。 */
  pickerOf(sessionId: string): RewindPickerSpec | null;
  /**
   * 转录里「当前分支上的用户 prompt」序列（内容与索引的唯一真源）。
   * null = 这个 harness 没有该面 / 转录读不到 → 回落读屏。
   */
  pointsOf(sessionId: string): Promise<RewindPoint[] | null>;
}

export type RewindOpenResult =
  | { ok: true; view: RewindPickerView }
  | Extract<AnswerResult, { ok: false }>;

export type RewindPrepareResult =
  | { ok: true; prompt: string; options: RewindPickerOption[] }
  | Extract<AnswerResult, { ok: false }>;

export type RewindCommitResult =
  | { ok: true; prompt: string; cleared: boolean }
  | Extract<AnswerResult, { ok: false }>;

const fail = (status: 400 | 404 | 409, error: string): Extract<AnswerResult, { ok: false }> => ({
  ok: false,
  status,
  error,
});

export class RewindPanels {
  private readonly panels = new Map<string, PanelState>();
  /** 上次回退成功后宿主回填进输入框的那条原文（只用来判断「框里这份是我们留的」）。 */
  private readonly refilled = new Map<string, { text: string; at: number }>();
  /** 正在开面板的请求（并发合并）。 */
  private readonly opening = new Map<string, Promise<RewindOpenResult>>();
  /** 已进确认屏、等选选项。 */
  private readonly prepared = new Map<string, PreparedState>();
  private readonly screen: RewindScreen;

  constructor(
    private readonly deps: RewindDeps,
    private readonly timing: RewindTiming = DEFAULT_TIMING,
  ) {
    this.screen = new RewindScreen(timing);
  }

  /**
   * 开面板并解析当前一屏；面板没出现/解析不出 → 409（不留半开状态）。
   * **同一会话并发合并**：`sendText` 是「粘贴 + 回车」，多开一次就真在 TUI 里多敲一条
   * `/rewind`（前端的 StrictMode 会把挂载 effect 跑两遍）。
   */
  async open(sessionId: string): Promise<RewindOpenResult> {
    const inflight = this.opening.get(sessionId);
    if (inflight) return inflight;
    const p = this.openOnce(sessionId);
    this.opening.set(sessionId, p);
    try {
      return await p;
    } finally {
      this.opening.delete(sessionId);
    }
  }

  private async openOnce(sessionId: string): Promise<RewindOpenResult> {
    const spec = this.deps.pickerOf(sessionId);
    if (!spec) return fail(409, '这个 harness 的回退只能在终端里操作');
    const target = await this.deps.target(sessionId, '打开回退面板');
    if (!target.ok) return target;
    if (typeof target.terminal.getPaneText !== 'function') {
      return fail(409, '当前终端后端读不到屏幕，无法确认回退面板状态');
    }
    const read = () => this.screen.read(target.terminal, target.paneId);
    const before = await read();
    if (before === null) return fail(409, '读不到终端屏幕，无法确认输入框状态');
    // 屏上已经是列表 → 直接收下，**绝不重发命令**：第二次的「粘贴 + 回车」落在已开着的
    // 面板上（回车会选中焦点行），比多一条历史更糟。这样也认「用户自己在 TUI 里开的」
    // 与「daemon 重启后状态丢了但面板还开着」——此时屏上的 `❯` 是面板焦点行，
    // 若先问输入框就会把它当成没发出去的草稿。
    const onScreen = spec.parseList(before);
    if (onScreen) {
      const resolved = await this.resolveView(sessionId, onScreen);
      this.prepared.delete(sessionId);
      this.panels.set(sessionId, {
        paneId: target.paneId,
        view: onScreen,
        points: resolved.points,
        at: Date.now(),
      });
      return { ok: true, view: resolved.view };
    }
    // 面板开着但空：Esc 关掉，如实说没有可退的点
    if (spec.emptyOf?.(before)) {
      await target.terminal.sendKeys(target.paneId, spec.keys.cancel).catch(() => {});
      return fail(409, '没有可回退的点（这个会话的历史已经在别处了）');
    }
    // 确认屏开着（有人已经在选选项了）：不打键，让用户在终端里收尾
    if (spec.parseConfirm(before) !== null) {
      return fail(409, '回退的确认屏已经开着，先在终端里处理完它');
    }
    // 命令只能从空输入框敲：框里有字时 `/rewind` 会接在后面、整条被当普通 prompt 提交
    // 回合在跑时命令会被当普通消息排队（面板不会开，之后还会自己发出去）
    if (spec.busyOf?.(before)) return fail(409, '会话正在跑回合，等它停下来再回退');
    const pending = spec.pendingInputOf?.(before) ?? null;
    if (pending) {
      const refilled = this.refilled.get(sessionId);
      if (
        refilled &&
        norm(pending) === norm(refilled.text) &&
        Date.now() - refilled.at <= this.timing.panelTtlMs
      ) {
        // 上一次回退后宿主回填的那条原文：再退一次它本来也要作废，清掉即可
        await target.terminal.sendKeys(target.paneId, spec.keys.clearInput).catch(() => {});
        await sleep(this.timing.keyGapMs);
      } else {
        return fail(
          409,
          `终端输入框里还有没发送的内容（${pending.slice(0, 24)}），先在终端里清空或发送它再回退`,
        );
      }
    }
    this.forget(sessionId);
    try {
      await target.terminal.sendText(target.paneId, spec.openCommand);
    } catch (err) {
      return fail(409, err instanceof Error ? err.message : String(err));
    }
    const deadline = Date.now() + this.timing.openTimeoutMs;
    let stable: RewindPickerView | null = null;
    while (Date.now() < deadline) {
      await sleep(this.timing.pollMs);
      const screen = await read();
      const view = screen ? spec.parseList(screen) : null;
      if (!view) continue;
      // 面板刚开的几拍全是重绘中间态：条目逐段画、`↑N more` 两拍更新——第一拍
      // 的 view 常残缺（2026-12-10 用户实测「没滚动到最新 + 点击没反应」），与
      // 上一拍比对稳定一致才交给前端。
      if (stable && sameView(stable, view)) {
        const resolved = await this.resolveView(sessionId, view);
        this.panels.set(sessionId, {
          paneId: target.paneId,
          view,
          points: resolved.points,
          at: Date.now(),
        });
        return { ok: true, view: resolved.view };
      }
      stable = view;
    }
    // 空面板：开是开出来了，但一条能退的都没有（退过一次 = 历史已 fork 走）。如实报，关掉。
    const now = await read();
    if (now && spec.emptyOf?.(now)) {
      await target.terminal.sendKeys(target.paneId, spec.keys.cancel).catch(() => {});
      return fail(409, '没有可回退的点（这个会话的历史已经在别处了）');
    }
    // 没开成：面板真开着（只是文法没认出来）才按 Esc 关掉；命令根本没生效就只清输入框
    // ——Esc 打在跑着的回合上是「中断」，那是比留在输入框里更重的伤害
    const cleanupKey = now && spec.listHeader.test(now) ? spec.keys.cancel : spec.keys.clearInput;
    await target.terminal.sendKeys(target.paneId, cleanupKey).catch(() => {});
    return fail(409, '回退面板没有打开（会话可能正忙，或命令被当成了普通消息）');
  }

  /**
   * 把「屏上读到的结构」换成「要交给前端的列表」：文本与索引以**转录**为准，
   * 屏只提供窗口计数、焦点与 `(current)`/前会话行的占位。
   *
   * 对账不符 ⇒ 回落屏上文本（面板身份已由三样锚确认，退错点的风险不在这里）。
   * 宿主面板的条目口径不透明（排队吸收的消息、`--resume` 带进来的前会话，
   * 都只体现在屏上），对不上就说明有一类我们看不见的条目 —— 此时**降级而不拒答**：
   * 屏上文本可能被截断，但位置与索引仍是宿主自己给的。
   */
  private async resolveView(
    sessionId: string,
    view: RewindPickerView,
  ): Promise<{ view: RewindPickerView; points: RewindPoint[] | null }> {
    const points = await this.deps.pointsOf(sessionId);
    if (!points || view.previousSession) return { view, points: null };
    const onScreen = view.items.filter((it) => it.text !== null).length;
    if (view.moreAbove + onScreen + view.moreBelow !== points.length) {
      return { view, points: null };
    }
    const items = view.items.map((it) => {
      if (it.text === null) return it;
      const p = points[it.index];
      return p ? { ...it, text: p.text } : it;
    });
    return { view: { ...view, items }, points };
  }

  /** 选条目 → 进确认屏 → 读回**宿主真正给的那几项**（不自己编档位）。 */
  async prepare(sessionId: string, index: number): Promise<RewindPrepareResult> {
    const spec = this.deps.pickerOf(sessionId);
    if (!spec) return fail(409, '这个 harness 的回退只能在终端里操作');
    const panel = this.panels.get(sessionId);
    if (!panel || Date.now() - panel.at > this.timing.panelTtlMs) {
      return fail(409, '回退面板已关闭或过期，请重新敲 /rewind');
    }
    const target = await this.deps.target(sessionId, '回退');
    if (!target.ok) return target;
    if (target.paneId !== panel.paneId) {
      this.panels.delete(sessionId);
      return fail(409, '会话换到别的终端了，请重新敲 /rewind');
    }
    const terminal = target.terminal;
    const read = () => this.screen.read(terminal, panel.paneId);
    const cancel = async (): Promise<void> => {
      this.panels.delete(sessionId);
      await this.screen.dismiss(terminal, panel.paneId, spec);
    };

    // ① 重读屏：面板内容必须和打开时一致（期间可能有消息投进来把键打进了面板）。
    //  读屏常赶上 fullscreen 重绘半更新帧（parseList 认不出）——**认不出 ≠ 内容
    //  变了**，等面板可判定再比（宽窗）；真变了才 409（2026-12-10 用户实测：点击
    //  条目秒回 409「内容变了」，实际面板还好好的）。
    const settled = await this.screen.waitFor(read, spec, (s) => spec.parseList(s), this.timing.confirmTimeoutMs);
    const view = settled ? spec.parseList(settled.screen) : null;
    if (!view || !sameView(view, panel.view)) {
      await cancel();
      return fail(409, '回退面板内容变了，请重新敲 /rewind');
    }
    const item = view.items.find((it) => it.index === index);
    if (!item || item.text === null) return fail(400, '这条不是可回退的消息');
    // 落点原文取转录全文（盘上有、且不会被屏宽截断）；没有转录就退回屏上那份
    const target0 = panel.points?.find((p) => p.index === index)?.text ?? item.text;

    // ② 焦点当前停在哪一条（读屏得到，不假设恒在 `(current)`：面板被 Esc 退回、
    // 或用户在 TUI 里动过，焦点都可能留在别处），朝目标方向打该打的键
    const openFocus = view.items.find((it) => it.focused)?.index;
    if (openFocus === undefined) {
      await cancel();
      return fail(409, '读不出回退面板的焦点位置，已退出（未做任何回退）');
    }
    const steps = openFocus - item.index;
    try {
      for (let i = 0; i < Math.abs(steps); i++) {
        await terminal.sendKeys(panel.paneId, steps > 0 ? spec.keys.up : spec.keys.down);
        await sleep(this.timing.keyGapMs);
      }
    } catch (err) {
      await cancel();
      return fail(409, err instanceof Error ? err.message : String(err));
    }
    // ②b 回车前观察焦点落点，但**观察只写文案、不判生死**（2026-12-10 用户实测：
    //  「焦点没离开当前点」判死线误杀——焦点实际已落对，3s 观察窗内每拍读屏都赶上
    //  fullscreen 重绘半更新屏，parseList 认不出就被当成「焦点没动」）。权威落点
    //  核对本来就在 ③ 的 samePrompt（确认屏显示的原文比对）：焦点真没动时回车进
    //  的是 current 的确认屏，samePrompt 拦下后照样干净退出——比读屏观察可信。
    let focusNote: string | null = null;
    if (steps !== 0) {
      const moved = await this.screen.waitFor(
        read,
        spec,
        (s) => {
          const f = spec.parseList(s)?.items.find((it) => it.focused);
          return f && f.index !== openFocus ? f : null;
        },
        this.timing.confirmTimeoutMs,
      );
      const landed = moved ? spec.parseList(moved.screen)?.items.find((it) => it.focused) : null;
      if (!landed) focusNote = '键打进去后读屏没观察到焦点移动';
      else if (landed.index !== index) focusNote = '焦点没有落在选中的那条消息上';
    }
    try {
      await terminal.sendKeys(panel.paneId, spec.keys.accept);
    } catch (err) {
      await cancel();
      return fail(409, err instanceof Error ? err.message : String(err));
    }

    // ③ 等确认屏（宽窗，fullscreen 重绘一帧可达数百 ms）；没出现 = 键没打进去/
    //  面板已关——不硬来。错误文案带上 ②b 的观察备注（是辅助信息不是判据）。
    const confirm = await this.screen.waitFor(read, spec, (s) => spec.parseConfirm(s), this.timing.confirmTimeoutMs);
    if (!confirm) {
      this.panels.delete(sessionId);
      await this.screen.dismiss(terminal, panel.paneId, spec);
      return fail(
        409,
        focusNote
          ? `${focusNote}，确认屏也没有出现，已退出（未做任何回退）`
          : '回退面板没有进入确认屏，键可能没打进去（已退出，未做任何回退）',
      );
    }
    // 核对落点：确认屏会显示被选中的原文（长文按宽度截断），前 24 字对不上就是选错了条
    if (!this.screen.samePrompt(confirm.prompt, target0)) {
      await cancel();
      return fail(409, '确认屏里显示的不是选中的那条消息，已退出（未做任何回退）');
    }
    const options = spec.parseConfirm(confirm.screen) ?? [];
    this.prepared.set(sessionId, {
      paneId: panel.paneId,
      prompt: target0,
      options,
      at: Date.now(),
    });
    return { ok: true, prompt: target0, options };
  }

  /** 在宿主给的选项里挑一项提交（`option` = 屏上原样的文案）。 */
  async commit(sessionId: string, option: string): Promise<RewindCommitResult> {
    const spec = this.deps.pickerOf(sessionId);
    if (!spec) return fail(409, '这个 harness 的回退只能在终端里操作');
    const prepared = this.prepared.get(sessionId);
    if (!prepared || Date.now() - prepared.at > this.timing.panelTtlMs) {
      this.prepared.delete(sessionId);
      return fail(409, '还没确认好要退到哪一条，请重新敲 /rewind');
    }
    const target = await this.deps.target(sessionId, '回退');
    if (!target.ok) return target;
    if (target.paneId !== prepared.paneId) {
      this.forget(sessionId);
      return fail(409, '会话换到别的终端了，请重新敲 /rewind');
    }
    const terminal = target.terminal;
    const read = () => this.screen.read(terminal, prepared.paneId);
    const cancel = async (): Promise<void> => {
      this.forget(sessionId);
      await this.screen.dismiss(terminal, prepared.paneId, spec);
    };

    // 确认屏必须还在、且回显的还是那一条（期间可能在 TUI 里被人按过）
    const screen = await read();
    const options = screen ? spec.parseConfirm(screen) : null;
    if (!options) {
      await cancel();
      return fail(409, '确认屏不见了，已退出（未做任何回退）');
    }
    if (!this.screen.samePrompt(spec.confirmPrompt?.(screen ?? '') ?? null, prepared.prompt)) {
      await cancel();
      return fail(409, '确认屏里显示的不是选中的那条消息，已退出（未做任何回退）');
    }
    const picks = options.filter((o) => !o.cancel);
    const want = picks.findIndex((o) => o.label === option);
    if (want < 0) return fail(400, `宿主没有「${option}」这个回退选项`);
    const selected = picks.findIndex((o) => o.selected);
    if (selected < 0) {
      await cancel();
      return fail(409, '读不出宿主把焦点放在哪一项上，已退出（未做任何回退）');
    }
    const steps = want - selected;
    try {
      for (let i = 0; i < Math.abs(steps); i++) {
        await terminal.sendKeys(prepared.paneId, steps > 0 ? spec.keys.down : spec.keys.up);
        await sleep(this.timing.keyGapMs);
      }
    } catch (err) {
      await cancel();
      return fail(409, err instanceof Error ? err.message : String(err));
    }
    // 回车前核对焦点确实落在要的那一项上
    const landed = await this.screen.waitFor(
      read,
      spec,
      (s) => {
        const now = spec.parseConfirm(s);
        return now?.find((o) => o.selected)?.label === option ? now : null;
      },
      this.timing.confirmTimeoutMs,
    );
    if (!landed) {
      await cancel();
      return fail(409, '焦点没有落在选中的那项上，已退出（未做任何回退）');
    }

    // 提交并等面板消失
    try {
      await terminal.sendKeys(prepared.paneId, spec.keys.accept);
    } catch (err) {
      this.forget(sessionId);
      return fail(409, err instanceof Error ? err.message : String(err));
    }
    this.forget(sessionId);
    const done = await this.screen.waitFor(
      read,
      spec,
      (s) => spec.parseList(s) === null && spec.parseConfirm(s) === null,
      this.timing.settleTimeoutMs,
    );
    if (!done) return fail(409, '回退已提交，但没确认到面板关闭——请看一眼终端');
    // 宿主会把这条原文回填进输入框；记下它，下次再开面板时认得出来、可以直接清掉
    this.refilled.set(sessionId, { text: prepared.prompt, at: Date.now() });
    const cleared = await this.screen.clearRefill(terminal, prepared.paneId, spec, prepared.prompt, read);
    return { ok: true, prompt: prepared.prompt, cleared };
  }

  private forget(sessionId: string): void {
    this.panels.delete(sessionId);
    this.prepared.delete(sessionId);
  }

  /** 关掉面板（用户取消 / 换会话）。 */
  async cancel(sessionId: string): Promise<{ ok: true } | Extract<AnswerResult, { ok: false }>> {
    const known = this.panels.get(sessionId) ?? this.prepared.get(sessionId);
    this.forget(sessionId);
    const spec = this.deps.pickerOf(sessionId);
    if (!spec) return { ok: true };
    try {
      const target = await this.deps.target(sessionId, '关闭回退面板');
      if (!target.ok || typeof target.terminal.getPaneText !== 'function') return { ok: true };
      const paneId = known?.paneId ?? target.paneId;
      await this.screen.dismiss(target.terminal, paneId, spec);
    } catch {
      // 面板本就关着/终端没了：取消本来就是「尽量收干净」，不把噪声当失败
    }
    return { ok: true };
  }
}
