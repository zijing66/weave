import path from 'node:path';
import { HARNESS_LIFECYCLE, isHarness, type Harness } from '@weavecode/core';
import {
  PENDING_WT_PREFIX,
  type SessionWorktreeEntry,
  type WorktreeGitExec,
} from './types.js';
import {
  cleanupSessionWorktree,
  defaultWorktreeGitExec,
  mergeSessionWorktree,
  type MergeOutcome,
} from './git-exec.js';
import {
  readWorktreeRegistry,
  removeWorktreeEntry,
  upsertWorktreeEntry,
  writeWorktreeRegistry,
} from './registry.js';

/** 退出事件名（谁的 sessionExit 归 harness 生命周期表；非法 harness = 无退出事件）。 */
export function sessionExitEventOf(harness: string | null | undefined): string | null {
  if (!isHarness(harness)) return null;
  return HARNESS_LIFECYCLE[harness].sessionExit;
}

// ---- 结束并回的驱动（daemon 侧轮询，照 SessionSweeper/SnapshotRefresher 的哲学）----

export interface WorktreeMergeScanDeps {
  /** 会话行（listWithCounts 的派生字段 lastEventType / harness 是退出判据）；函数形态 = 每拍现取。 */
  sessions:
    | ReadonlyArray<{
        sessionId: string;
        harness?: Harness | null;
        lastEventType?: string | null;
      }>
    | Promise<
        ReadonlyArray<{
          sessionId: string;
          harness?: Harness | null;
          lastEventType?: string | null;
        }>
      >
    | (() =>
        | ReadonlyArray<{
            sessionId: string;
            harness?: Harness | null;
            lastEventType?: string | null;
          }>
        | Promise<
            ReadonlyArray<{
              sessionId: string;
              harness?: Harness | null;
              lastEventType?: string | null;
            }>
          >);
  /** 项目路径反查（登记里的 projectId）。 */
  projectPathOf(projectId: number): string | undefined;
  /** 占位认领用：某项目最近的 hook 事件（payload 里带 cwd，事件序新→旧）。 */
  recentEventsOf?(projectId: number): ReadonlyArray<{ sessionId: string | null; payload: string }>;
  hooksDir: string;
  exec?: WorktreeGitExec;
  /** 每次登记变化后的回调（web 的合并状态展示走既有 sessions 失效帧）。 */
  onChange?: () => void;
  /** 占位认领完成后的钩（出征账本同一拍改写 session_key；G3）。 */
  onClaim?: (pendingKey: string, sessionId: string) => void;
  /** B5 并回改走合并梯（G6 前置小批；2026-11-10 裁决「并回同梯同规」）：装配方
   *  注入「临时 merge worktree 里跑 runMergeLadder + update-ref」；缺省回落旧的
   *  一刀 merge（不引梯子的部署照旧可用）。 */
  mergeViaLadder?: (projectPath: string, entry: SessionWorktreeEntry) => Promise<MergeOutcome>;
}

/**
 * 扫一轮：登记里 status=active 且其会话已发退出事件的 → 并回 + 落盘收尾。
 * 挂点在 ingest 消费（inbox-worker）之外的 daemon 定时拍——**不动 B1 文件域**
 * （message-deliverer / delivery/send / inbox-worker），由装配方 15s 一拍调用。
 * 重启恢复即同一条路：登记在 cache 里，重启后第一次扫描把上次没接上的并回接完。
 *
 * 返回处理的会话数（测试断言用；无候选 = 0，可反复调用）。
 */
export async function sweepWorktreeMerges(deps: WorktreeMergeScanDeps): Promise<number> {
  const exec = deps.exec ?? defaultWorktreeGitExec;
  const entries = readWorktreeRegistry(deps.hooksDir);
  // 占位认领先走：pending 登记按「最近事件里 cwd 恰为该 worktree 路径」的会话改绑。
  if (deps.recentEventsOf) {
    for (const [key, entry] of Object.entries(entries)) {
      if (!key.startsWith(PENDING_WT_PREFIX)) continue;
      const events = deps.recentEventsOf(entry.projectId);
      for (const ev of events) {
        if (!ev.sessionId) continue;
        const cwd = payloadCwdOf(ev.payload);
        if (cwd && path.normalize(cwd) === path.normalize(entry.path)) {
          delete entries[key];
          entries[ev.sessionId] = { ...entry, sessionId: ev.sessionId };
          writeWorktreeRegistry(deps.hooksDir, entries);
          deps.onClaim?.(key, ev.sessionId);
          deps.onChange?.();
          break;
        }
      }
    }
  }
  let handled = 0;
  const active = Object.values(entries).filter((entry) => entry.status === 'active');
  if (active.length === 0) return 0;
  const sessionRows = await (typeof deps.sessions === 'function' ? deps.sessions() : deps.sessions);
  for (const entry of active) {
    const session = sessionRows.find((s) => s.sessionId === entry.sessionId);
    const exit = sessionExitEventOf(session?.harness);
    // 会话行没了（手动删过）或退出事件还没到：都不动（前者交孤儿清扫）
    if (!session || !exit || session.lastEventType !== exit) continue;
    const projectPath = deps.projectPathOf(entry.projectId);
    if (!projectPath) continue;
    const outcome = deps.mergeViaLadder
      ? await deps.mergeViaLadder(projectPath, entry)
      : await mergeSessionWorktree(projectPath, entry, exec);
    const merged: SessionWorktreeEntry = outcome.ok
      ? { ...entry, status: 'merged', at: new Date().toISOString() }
      : outcome.conflict
        ? { ...entry, status: 'conflict', message: outcome.error, at: new Date().toISOString() }
        : { ...entry, status: 'error', message: outcome.error, at: new Date().toISOString() };
    upsertWorktreeEntry(deps.hooksDir, merged);
    if (outcome.ok) {
      await cleanupSessionWorktree(projectPath, entry, exec);
      removeWorktreeEntry(deps.hooksDir, entry.sessionId);
    }
    handled++;
    deps.onChange?.();
  }
  return handled;
}

/** 并回扫描节拍：15s 一拍（退出事件落库到并回之间的最坏延迟；同 SessionSweeper 量级）。 */
export const WORKTREE_SWEEP_INTERVAL_MS = 15_000;

/**
 * 两个 daemon 入口（start.ts / dev-entry.ts）共用的装配点：起定时器（unref——
 * 定时器不吊住 daemon 退出）。启动即扫一轮：上一个进程死前没接完的并回
 * （登记在 cache），重启后第一拍就接上（rearm 哲学）。
 */
export function startWorktreeMergeSweeper(
  deps: WorktreeMergeScanDeps,
): NodeJS.Timeout {
  const tick = (): void => {
    void sweepWorktreeMerges(deps).catch(() => {
      // 单轮失败（git 环境抖动等）不吊住调度：下一拍自会重试（登记状态如实可见）
    });
  };
  tick();
  const timer = setInterval(tick, WORKTREE_SWEEP_INTERVAL_MS);
  timer.unref();
  return timer;
}

/** hook 事件 payload 里的 cwd（只解 JSON 的这一个字段；坏行 = null，不猜）。 */
function payloadCwdOf(payload: string): string | null {
  try {
    const raw: unknown = JSON.parse(payload);
    if (typeof raw !== 'object' || raw === null) return null;
    const cwd = (raw as { cwd?: unknown }).cwd;
    return typeof cwd === 'string' && cwd ? cwd : null;
  } catch {
    return null;
  }
}

/**
 * 占位认领（登记的 pending 键 → 真实 sessionId）：按 cwd 前缀反查 pending 登记，
 * 命中即改绑（目录名 / 分支名不动——分支与目录是会话的身份，登记键只是索引）。
 * 返回改绑后的登记（null = 没有占位命中；cwd 不是 worktree 目录也走 null）。
 */
export function claimPendingSessionWorktree(
  hooksDir: string,
  sessionId: string,
  cwd: string | null | undefined,
): SessionWorktreeEntry | null {
  if (!cwd || sessionId.startsWith(PENDING_WT_PREFIX)) return null;
  const normalized = path.normalize(cwd);
  const entries = readWorktreeRegistry(hooksDir);
  for (const [key, entry] of Object.entries(entries)) {
    if (!key.startsWith(PENDING_WT_PREFIX)) continue;
    if (path.normalize(entry.path) !== normalized) continue;
    delete entries[key];
    entries[sessionId] = { ...entry, sessionId };
    writeWorktreeRegistry(hooksDir, entries);
    return entries[sessionId]!;
  }
  return null;
}
