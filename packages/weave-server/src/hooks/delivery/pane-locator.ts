import { join } from 'node:path';
import { RUNTIME_INSTANCE_ENV, type Harness } from '@weavecode/core';
import { writeJsonLedger } from '../../db/json-ledger.js';
import type { SessionTerminal } from '../../daemon/opener.js';
import type { ProjectRepository } from '../../repositories/projects.js';
import type { SessionRepository } from '../../repositories/sessions.js';
import { livenessSurfaceFor } from '../../surfaces.js';
import type { PromptTerminal } from './types.js';
import {
  PANE_CLAIM_HANDOVER_MS,
  PANE_ENVS_FILE,
  PENDING_ORIGINS_FILE,
  PENDING_ORIGIN_TTL_MS,
  normalizeSocketKey,
  readPaneEnvs,
  readPendingOrigins,
  type PendingOrigin,
} from './types.js';
import { locateTerminalPane } from './keys.js';
import { sessionTerminals as sessionTerminalsView } from './views.js';

export interface PaneLocatorDeps {
  hooksDir: string;
  sessions: Pick<SessionRepository, 'getBySessionId' | 'livenessRowOf'>;
  projects: Pick<ProjectRepository, 'getById'>;
  livenessOf?: () => Map<string, boolean>;
  harnessOfSession: (sessionId: string) => Harness | null;
  terminalChannel: () => PromptTerminal | null;
}

/**
 * 会话 pane 定位域：旁路 env（hook 上报 / 起点候选）、冲突裁决、实例 pid 记忆与
 * 落盘。投递、击键、终端分组共用这一份定位事实。
 */
export class PaneLocator {
  readonly paneEnvs: Map<string, Record<string, string>>;
  private readonly revokedPaneEnvs = new Set<string>();
  private readonly paneEnvConflicts = new Map<string, string>();
  private readonly instancePids = new Map<string, number>();
  private persistedPaneEnvs: string;
  private pendingOrigins: PendingOrigin[];
  private persistedPendingOrigins: string;

  constructor(private readonly deps: PaneLocatorDeps) {
    const loadedPaneEnvs = readPaneEnvs(join(deps.hooksDir, PANE_ENVS_FILE));
    this.paneEnvs = new Map(Object.entries(loadedPaneEnvs));
    this.persistedPaneEnvs = JSON.stringify(loadedPaneEnvs);
    this.pendingOrigins = readPendingOrigins(join(deps.hooksDir, PENDING_ORIGINS_FILE));
    this.persistedPendingOrigins = JSON.stringify(this.pendingOrigins);
  }

  notePaneEnv(sessionId: string, env: Record<string, string>, harness?: Harness | null): void {
    const sig = JSON.stringify(env);
    const instanceId = env[RUNTIME_INSTANCE_ENV];
    const pid = harness ? (livenessSurfaceFor(harness)?.pidOfEnv?.(env) ?? null) : null;
    if (instanceId && pid !== null) {
      this.instancePids.set(instanceId, pid);
    }
    for (const [other, otherEnv] of this.paneEnvs) {
      if (other === sessionId || JSON.stringify(otherEnv) !== sig) continue;
      const otherSeen = this.deps.sessions.getBySessionId(other)?.lastSeenAt;
      const quietMs = otherSeen ? Date.now() - Date.parse(otherSeen) : Number.POSITIVE_INFINITY;
      if (quietMs < PANE_CLAIM_HANDOVER_MS) {
        this.paneEnvs.delete(sessionId);
        this.paneEnvConflicts.set(sessionId, other);
        this.persistPaneEnvs();
        return;
      }
      this.paneEnvs.delete(other);
      this.revokedPaneEnvs.add(other);
    }
    this.paneEnvConflicts.delete(sessionId);
    this.paneEnvs.set(sessionId, env);
    this.revokedPaneEnvs.delete(sessionId);
    this.persistPaneEnvs();
  }

  conflictOf(sessionId: string): string | null {
    return this.paneEnvConflicts.get(sessionId) ?? null;
  }

  hasConflict(sessionId: string): boolean {
    return this.paneEnvConflicts.has(sessionId);
  }

  known(sessionId: string): boolean {
    return this.paneEnvs.has(sessionId);
  }

  envOf(sessionId: string): Record<string, string> | undefined {
    return this.paneEnvs.get(sessionId);
  }

  ownPidsOfSession(sessionId: string, instanceIds: readonly string[]): number[] {
    const out = new Set<number>();
    for (const id of instanceIds) {
      const remembered = this.instancePids.get(id);
      if (remembered !== undefined) out.add(remembered);
    }
    const env = this.paneEnvs.get(sessionId);
    const envInstanceId = env?.[RUNTIME_INSTANCE_ENV];
    const harness = this.deps.harnessOfSession(sessionId);
    const pid = env && harness ? (livenessSurfaceFor(harness)?.pidOfEnv?.(env) ?? null) : null;
    if (envInstanceId && instanceIds.includes(envInstanceId) && pid !== null) {
      out.add(pid);
    }
    return [...out];
  }

  sessionIdOfInstance(instanceId: string): string | null {
    for (const [sessionId, env] of this.paneEnvs) {
      if (env[RUNTIME_INSTANCE_ENV] === instanceId) return sessionId;
    }
    return null;
  }

  sessionIdOfPaneEnv(env: Record<string, string>): string | null {
    const paneId = env['WEZTERM_PANE'];
    const socketKey = normalizeSocketKey(env['WEZTERM_UNIX_SOCKET']);
    if (paneId == null && socketKey == null) return null;
    for (const [sessionId, other] of this.paneEnvs) {
      if (paneId != null && other['WEZTERM_PANE'] !== paneId) continue;
      if (
        socketKey != null &&
        normalizeSocketKey(other['WEZTERM_UNIX_SOCKET']) !== socketKey
      ) {
        continue;
      }
      return sessionId;
    }
    return null;
  }

  notePendingOrigin(origin: { harness: Harness; projectId: number; env: Record<string, string> }): void {
    this.pendingOrigins = this.pendingOrigins.filter(
      (o) => Date.now() - Date.parse(o.at) < PENDING_ORIGIN_TTL_MS,
    );
    this.pendingOrigins.push({ ...origin, at: new Date().toISOString() });
    this.persistPendingOrigins();
  }

  claimPendingOrigin(sessionId: string, harness: Harness, projectId: number): void {
    const i = this.pendingOrigins.findIndex(
      (o) => o.harness === harness && o.projectId === projectId,
    );
    if (i < 0) return;
    const [claimed] = this.pendingOrigins.splice(i, 1);
    this.notePaneEnv(sessionId, claimed!.env, harness);
    this.persistPendingOrigins();
  }

  private persistPaneEnvs(): void {
    const next = JSON.stringify(Object.fromEntries(this.paneEnvs));
    if (next === this.persistedPaneEnvs) return;
    writeJsonLedger(join(this.deps.hooksDir, PANE_ENVS_FILE), JSON.parse(next));
    this.persistedPaneEnvs = next;
  }

  private persistPendingOrigins(): void {
    const next = JSON.stringify(this.pendingOrigins);
    if (next === this.persistedPendingOrigins) return;
    writeJsonLedger(join(this.deps.hooksDir, PENDING_ORIGINS_FILE), this.pendingOrigins);
    this.persistedPendingOrigins = next;
  }

  /** 会话退出/删除：pane 定位清、冲突失效，并显式报 null 摘出终端分组。 */
  detach(sessionId: string, opts: { handoff?: boolean } = {}): void {
    const env = this.paneEnvs.get(sessionId);
    this.paneEnvs.delete(sessionId);
    const blocked = [...this.paneEnvConflicts].filter(([, holder]) => holder === sessionId);
    if (opts.handoff) {
      for (const [id] of blocked) this.paneEnvConflicts.delete(id);
      const successor = blocked[blocked.length - 1]?.[0];
      if (successor && env) {
        this.paneEnvs.set(successor, env);
        this.revokedPaneEnvs.delete(successor);
      }
    } else {
      for (const [id] of blocked) this.paneEnvConflicts.delete(id);
      this.closePaneBestEffort(sessionId, env);
    }
    this.revokedPaneEnvs.add(sessionId);
    this.persistPaneEnvs();
  }

  forgetSession(sessionId: string): void {
    this.paneEnvs.delete(sessionId);
    this.paneEnvConflicts.delete(sessionId);
    this.revokedPaneEnvs.add(sessionId);
    this.persistPaneEnvs();
  }

  forgetProject(projectId: number, sessionIds: readonly string[] = []): void {
    const before = this.pendingOrigins.length;
    this.pendingOrigins = this.pendingOrigins.filter((o) => o.projectId !== projectId);
    if (this.pendingOrigins.length !== before) this.persistPendingOrigins();
    let dropped = false;
    for (const sessionId of sessionIds) dropped = this.paneEnvs.delete(sessionId) || dropped;
    if (dropped) this.persistPaneEnvs();
  }

  private closePaneBestEffort(
    sessionId: string,
    env: Record<string, string> | undefined,
  ): void {
    if (!env) return;
    void (async () => {
      try {
        const terminal = this.deps.terminalChannel();
        if (!terminal) return;
        const session = this.deps.sessions.getBySessionId(sessionId);
        const project =
          session?.projectId == null ? null : this.deps.projects.getById(session.projectId);
        if (!session || !project) return;
        const pane = await locateTerminalPane(terminal, new Map([[sessionId, env]]), session, project);
        if (pane) await terminal.closePane(pane.id);
      } catch {
        // pane 清理是锦上添花，任何失败静默
      }
    })();
  }

  async sessionTerminals(): Promise<Record<string, SessionTerminal | null>> {
    const screens = await sessionTerminalsView(
      this.deps,
      this.deps.terminalChannel(),
      this.paneEnvs,
      () => this.persistPaneEnvs(),
      this.revokedPaneEnvs,
    );
    const live = this.deps.livenessOf?.();
    if (live) {
      for (const [blocked, holder] of this.paneEnvConflicts) {
        if (live.get(holder) === false) this.paneEnvConflicts.delete(blocked);
      }
    }
    return screens;
  }
}
