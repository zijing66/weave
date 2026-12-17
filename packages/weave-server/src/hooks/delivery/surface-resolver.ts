import { isHarness, type Harness } from '@weavecode/core';
import {
  commandModeAt,
  type CommandInputMode,
  type CommandsSurface,
  type MessagingSurface,
  type RewindPoint,
  type RewindSurface,
} from '@weavecode/harness';
import type { HookEventRepository } from '../../repositories/hook-events.js';
import type { SessionRepository } from '../../repositories/sessions.js';
import { commandsSurfaceFor, messagingSurfaceFor, rewindSurfaceFor } from '../../surfaces.js';
import { hasImages, isLongPrompt, wireTextOf } from './channels.js';
import { locateTerminalPane } from './keys.js';
import type { PaneLocator } from './pane-locator.js';
import { resolveChannel } from './send.js';
import type { MessageMode, PipeMessage, PromptTerminal, ResolvedChannel } from './types.js';

export interface SurfaceResolverDeps {
  hookEvents: Pick<HookEventRepository, 'listBySession'>;
  sessions: Pick<SessionRepository, 'turnOpenOf'>;
  surfaceFor?: (harness: Harness) => MessagingSurface;
  rewindSurfaceFor?: (harness: Harness) => RewindSurface | null;
  commandsFor?: (harness: Harness) => CommandsSurface | null;
  terminal?: PromptTerminal;
  blockedByQuestion?: (sessionId: string) => boolean;
  transcriptPathOf?: (sessionId: string) => string | null;
  unboundInstanceOf?: (sessionId: string) => { projectId: number; harness: Harness } | null;
  paneLocator: PaneLocator;
}

/** harness 能力面解析域：会话 → 面、命令形态、回退面、通道裁决与终端定位。 */
export class SurfaceResolver {
  constructor(private readonly deps: SurfaceResolverDeps) {}

  surfaceOfSession(sessionId: string): MessagingSurface | null {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return null;
    return this.deps.surfaceFor?.(src) ?? messagingSurfaceFor(src);
  }

  interruptKeysOf(sessionId: string): readonly string[] | null {
    const surface = this.surfaceOfSession(sessionId);
    if (surface) return surface.interruptKeys;
    const unbound = this.deps.unboundInstanceOf?.(sessionId);
    if (!unbound) return null;
    return (this.deps.surfaceFor?.(unbound.harness) ?? messagingSurfaceFor(unbound.harness)).interruptKeys;
  }

  rewindSurfaceOf(sessionId: string): RewindSurface | null {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return null;
    return this.deps.rewindSurfaceFor?.(src) ?? rewindSurfaceFor(src);
  }

  rewindPointsOf(sessionId: string): Promise<RewindPoint[] | null> {
    const surface = this.rewindSurfaceOf(sessionId);
    if (!surface?.sessionRewindPoints) return Promise.resolve(null);
    return surface.sessionRewindPoints({
      sessionId,
      transcriptPath: this.deps.transcriptPathOf?.(sessionId) ?? null,
    });
  }

  commandModeOf(sessionId: string, text: string): CommandInputMode | null {
    const latest = this.deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
    if (!isHarness(src)) return null;
    const surface = this.deps.commandsFor?.(src) ?? commandsSurfaceFor(src);
    return surface ? commandModeAt(text, surface.inputModes) : null;
  }

  channelFor(
    mode: MessageMode,
    sessionId: string,
    surface: MessagingSurface,
  ): ResolvedChannel | { reason: string } {
    return resolveChannel(this.deps.sessions, () => this.terminalChannel() != null, mode, sessionId, surface);
  }

  async terminalPaneFor(
    session: { sessionId: string; title: string | null },
    project: { path: string },
  ): Promise<{ id: string } | null> {
    if (this.deps.paneLocator.hasConflict(session.sessionId)) return null;
    return locateTerminalPane(this.terminalChannel(), this.deps.paneLocator.paneEnvs, session, project);
  }

  terminalChannel(): PromptTerminal | null {
    const terminal = this.deps.terminal;
    return terminal && terminal.available() ? terminal : null;
  }

  modalBlocked(sessionId: string): boolean {
    return this.deps.blockedByQuestion?.(sessionId) === true;
  }

  wireTextOfEntry(entry: PipeMessage): string {
    return wireTextOf(entry, (sessionId) => this.surfaceOfSession(sessionId));
  }

  hasImagesEntry(entry: PipeMessage): boolean {
    return hasImages(entry);
  }

  pasteFirstEntry(entry: PipeMessage): boolean {
    return this.hasImagesEntry(entry) || isLongPrompt(this.wireTextOfEntry(entry));
  }
}
