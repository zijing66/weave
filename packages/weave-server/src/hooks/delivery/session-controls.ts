import { pidAliveOf, type SideQuestionSpec } from '@weavecode/harness';
import { combinedLivenessOf } from '../../daemon/liveness.js';
import {
  DONE_SCREEN,
  INTERRUPTED_SCREEN,
  INTERRUPT_FALLBACK_VERIFY_MS,
  INTERRUPT_VERIFY_MS,
  SCREEN_TAIL_LINES,
  type AnswerResult,
  type MessageDelivererDeps,
  type PromptTerminal,
} from './types.js';
import {
  ANSWER_ATOM,
  ANSWER_ATOM_GAP_MS,
  ANSWER_TEXT,
  CTRL_C_KITTY,
  ENTER,
  ESC_KITTY,
  MODEL_NAME,
  SHIFT_TAB,
  effortCommandFor,
  effortLevelsOf,
  modelCommand,
  sessionKeysTarget as locateKeysTarget,
  sleep,
} from './keys.js';
import type { PaneLocator } from './pane-locator.js';
import {
  RewindPanels,
  type RewindCommitResult,
  type RewindOpenResult,
  type RewindPrepareResult,
} from './rewind.js';
import type { SurfaceResolver } from './surface-resolver.js';

const SIDE_STEP_GAP_MS = 300;
const SIDE_PANEL_SETTLE_MS = 1_500;
const SIDE_POLL_INTERVAL_MS = 1_000;
const SIDE_POLL_BUDGET_MS = 120_000;
const SIDE_CLOSE_VERIFY_MS = 600;
const EFFORT_CONFIRM_CACHE_TTL_MS = 5 * 60_000;

export interface SessionControlsDeps {
  deps: MessageDelivererDeps;
  surfaces: SurfaceResolver;
  paneLocator: PaneLocator;
  emit: (message: Parameters<import('../bus.js').HookEventBus['emit']>[0]) => void;
}

/** 会话控制域：回退面板、作答、中断、关 pane、模式/模型/档位切换与旁路会话。 */
export class SessionControls {
  private readonly rewindPanels: RewindPanels;

  constructor(private readonly deps: SessionControlsDeps) {
    this.rewindPanels = new RewindPanels({
      target: (sessionId, action) => this.sessionKeysTarget(sessionId, action),
      pickerOf: (sessionId) => this.surfaces.rewindSurfaceOf(sessionId)?.picker ?? null,
      pointsOf: (sessionId) => this.surfaces.rewindPointsOf(sessionId),
    });
  }

  private get surfaces(): SurfaceResolver {
    return this.deps.surfaces;
  }

  private get paneLocator(): PaneLocator {
    return this.deps.paneLocator;
  }

  private get config(): MessageDelivererDeps {
    return this.deps.deps;
  }

  async rewindOpen(sessionId: string): Promise<RewindOpenResult> {
    return this.rewindPanels.open(sessionId);
  }

  async rewindPrepare(sessionId: string, index: number): Promise<RewindPrepareResult> {
    return this.rewindPanels.prepare(sessionId, index);
  }

  async rewindCommit(sessionId: string, option: string): Promise<RewindCommitResult> {
    return this.rewindPanels.commit(sessionId, option);
  }

  async rewindCancel(sessionId: string): Promise<AnswerResult> {
    return this.rewindPanels.cancel(sessionId);
  }

  async rewindRevert(sessionId: string, turnId: string): Promise<AnswerResult> {
    const surface = this.surfaces.rewindSurfaceOf(sessionId);
    if (!surface?.revert) {
      return { ok: false, status: 409, error: '这个 harness 的回退没有直接执行通道，请在终端里操作' };
    }
    const row = this.config.sessions.livenessRowOf(sessionId);
    const alive = row ? pidAliveOf(row, this.config.livenessOf?.() ?? combinedLivenessOf()) : null;
    if (alive !== false) {
      return {
        ok: false,
        status: 409,
        error:
          alive === true
            ? '会话实例仍在线（已中断或空闲也一样）——请改用宿主面板回退；直接回退需先停掉实例'
            : '会话状态未知（实例可能仍在线）——请改用宿主面板回退，或确认实例已停后再试',
      };
    }
    try {
      await surface.revert({ sessionId, point: { index: 0, text: '', at: '', turnId } });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        status: 409,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async answer(sessionId: string, atoms: readonly string[]): Promise<AnswerResult> {
    if (
      atoms.length === 0 ||
      !ANSWER_ATOM.test(atoms[0]!) ||
      atoms.some((a) => !ANSWER_ATOM.test(a) && !ANSWER_TEXT.test(a))
    ) {
      return { ok: false, status: 400, error: 'Invalid answer keys' };
    }
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      for (const [i, atom] of atoms.entries()) {
        if (i > 0) await sleep(ANSWER_ATOM_GAP_MS);
        await target.terminal.sendKeys(target.paneId, atom);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async interrupt(
    sessionId: string,
  ): Promise<
    | { ok: true; paneId: string; sent: boolean; confirmed: boolean }
    | Extract<AnswerResult, { ok: false }>
  > {
    const target = await this.sessionKeysTarget(sessionId, '击键');
    if (!target.ok) return target;
    const keys = this.surfaces.interruptKeysOf(sessionId);
    if (!keys) {
      return { ok: false, status: 400, error: 'Session has no hook events to determine its harness' };
    }
    const readScreen = async (): Promise<string | null> => {
      try {
        return (await target.terminal.getPaneText?.(target.paneId)) ?? null;
      } catch {
        return null;
      }
    };
    const stopped = (screen: string): boolean => {
      const tail = screen.split('\n').slice(-SCREEN_TAIL_LINES).join('\n');
      return INTERRUPTED_SCREEN.test(tail) || DONE_SCREEN.test(tail);
    };
    const verifyMs = this.config.interruptVerifyMs ?? INTERRUPT_VERIFY_MS;
    let confirmed = false;
    for (const [i, key] of keys.entries()) {
      try {
        await target.terminal.sendKeys(target.paneId, key);
      } catch (err) {
        if (i === 0) {
          return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
        }
        break;
      }
      await sleep(i === 0 ? verifyMs : INTERRUPT_FALLBACK_VERIFY_MS);
      const screen = await readScreen();
      if (screen === null) {
        return { ok: true, paneId: target.paneId, sent: true, confirmed: true };
      }
      if (stopped(screen)) {
        confirmed = true;
        break;
      }
    }
    return { ok: true, paneId: target.paneId, sent: true, confirmed };
  }

  async closeSidePanel(
    sessionId: string,
  ): Promise<AnswerResult & { confirmed?: boolean }> {
    const target = await this.sessionKeysTarget(sessionId, '击键');
    if (!target.ok) return target;
    const readScreen = async (): Promise<string | null> => {
      try {
        return (await target.terminal.getPaneText?.(target.paneId)) ?? null;
      } catch {
        return null;
      }
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await readScreen();
        await target.terminal.sendKeys(target.paneId, ESC_KITTY);
        await sleep(SIDE_CLOSE_VERIFY_MS);
        const after = await readScreen();
        if (before === null || after === null) return { ok: true, confirmed: true };
        if (after !== before) return { ok: true, confirmed: true };
      }
      return { ok: true, confirmed: false };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async closePane(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId, '关闭');
    if (!target.ok) return target;
    try {
      await target.terminal.closePane(target.paneId);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async cycleMode(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendKeys(target.paneId, SHIFT_TAB);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pressEnter(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendKeys(target.paneId, ENTER);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pressCtrlC(sessionId: string): Promise<AnswerResult> {
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendKeys(target.paneId, CTRL_C_KITTY);
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async setModel(sessionId: string, name: string): Promise<AnswerResult> {
    const trimmed = name.trim();
    if (!MODEL_NAME.test(trimmed)) {
      return { ok: false, status: 400, error: '模型名形态不合法（不含空白与控制字符，≤128 字符）' };
    }
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    try {
      await target.terminal.sendText(target.paneId, modelCommand(trimmed));
      return { ok: true };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async setEffort(
    sessionId: string,
    level: string,
  ): Promise<AnswerResult & { confirmExpected?: boolean }> {
    const trimmed = level.trim();
    const target = await this.sessionKeysTarget(sessionId);
    if (!target.ok) return target;
    const unboundHarness = this.config.unboundInstanceOf?.(sessionId)?.harness ?? null;
    const levels = effortLevelsOf(this.config.hookEvents, sessionId, unboundHarness);
    if (!levels.includes(trimmed)) {
      return { ok: false, status: 400, error: `思考强度档位不合法（可选：${levels.join(' / ') || '无'}）` };
    }
    const confirmExpected = this.effortConfirmExpected(sessionId, trimmed);
    try {
      await target.terminal.sendText(
        target.paneId,
        effortCommandFor(this.config.hookEvents, sessionId, unboundHarness, trimmed),
      );
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
    return confirmExpected ? { ok: true, confirmExpected } : { ok: true };
  }

  private effortConfirmExpected(sessionId: string, target: string): boolean {
    const last = this.config.lastAssistantOutput?.(sessionId);
    if (!last || last.outputTokens <= 0) return false;
    if (Date.now() - Date.parse(last.at) > EFFORT_CONFIRM_CACHE_TTL_MS) return false;
    return (this.config.currentEffort?.(sessionId) ?? null) !== target;
  }

  async askSideQuestion(
    sessionId: string,
    question: string,
  ): Promise<{ ok: true; question: string } | { ok: false; status: 400 | 404 | 409; error: string }> {
    if (!this.config.sessions.getBySessionId(sessionId)) {
      return { ok: false, status: 404, error: 'Session not found' };
    }
    const surface = this.surfaces.surfaceOfSession(sessionId);
    const spec = surface?.sideQuestion ?? null;
    if (!spec) {
      return {
        ok: false,
        status: 409,
        error:
          surface?.unsupportedReasons?.sideQuestion ??
          '这个 harness 没有旁路会话通道',
      };
    }
    const valid = spec.validate(question);
    if (!valid.ok) return { ok: false, status: 400, error: valid.error };
    if (spec.prerequisite && this.config.sessions.hasRunOf(sessionId) !== true) {
      return { ok: false, status: 409, error: spec.prerequisite };
    }
    const target = await this.sessionKeysTarget(sessionId, '发起旁路会话');
    if (!target.ok) return target;
    try {
      if (spec.screen) {
        this.pollScreenAnswer(sessionId, target.terminal, target.paneId, spec, valid.text);
        return { ok: true, question: valid.text };
      }
      await target.terminal.sendText(target.paneId, spec.command(valid.text));
      return { ok: true, question: valid.text };
    } catch (err) {
      return { ok: false, status: 409, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private pollScreenAnswer(
    sessionId: string,
    terminal: PromptTerminal,
    paneId: string,
    spec: SideQuestionSpec,
    question: string,
  ): void {
    const screen = spec.screen!;
    const readScreen = async (): Promise<string | null> =>
      (await terminal.getPaneText?.(paneId).catch(() => null)) ?? null;
    void (async () => {
      const before = (await readScreen()) ?? '';
      await terminal.sendKeys(paneId, screen.openKeys).catch(() => {});
      await sleep(SIDE_STEP_GAP_MS);
      await terminal.sendKeys(paneId, screen.submitKey).catch(() => {});
      await sleep(SIDE_PANEL_SETTLE_MS);
      let now = await readScreen();
      if (!now || !screen.panelOpen(now)) {
        await terminal.sendKeys(paneId, screen.submitKey).catch(() => {});
        await sleep(SIDE_PANEL_SETTLE_MS);
        now = await readScreen();
        if (!now || !screen.panelOpen(now)) return;
      }
      await terminal.sendText(paneId, question).catch(() => {});
      await sleep(SIDE_STEP_GAP_MS);
      await terminal.sendKeys(paneId, screen.submitKey).catch(() => {});
      const deadline = Date.now() + SIDE_POLL_BUDGET_MS;
      let answer: string | null = null;
      while (Date.now() < deadline) {
        await sleep(SIDE_POLL_INTERVAL_MS);
        now = await readScreen();
        if (now == null) return;
        const got = screen.extractAnswer(question, before, now);
        if (!got.done) continue;
        answer = got.answer;
        break;
      }
      if (answer != null) {
        this.config.sideAnswerStore?.answerById(sessionId, question, answer);
        this.deps.emit({ kind: 'sideQuestion.answered', sessionId, at: new Date().toISOString() } as never);
      }
      const final = await readScreen();
      if (final && screen.panelOpen(final)) {
        await terminal.sendKeys(paneId, screen.closeKey).catch(() => {});
      }
    })();
  }

  private async sessionKeysTarget(
    sessionId: string,
    action = '击键',
  ): Promise<{ ok: true; terminal: PromptTerminal; paneId: string } | Extract<AnswerResult, { ok: false }>> {
    return locateKeysTarget(this.keysDeps(), sessionId, action);
  }

  private keysDeps() {
    return {
      sessions: this.config.sessions,
      projects: this.config.projects,
      hookEvents: this.config.hookEvents,
      terminalChannel: () => this.surfaces.terminalChannel(),
      terminalPaneFor: (session: { sessionId: string; title: string | null }, project: { path: string }) =>
        this.surfaces.terminalPaneFor(session, project),
      paneEnvConflictOf: (sessionId: string) => this.paneLocator.conflictOf(sessionId),
      unboundInstanceOf: (sessionId: string) => this.config.unboundInstanceOf?.(sessionId) ?? null,
    };
  }
}
