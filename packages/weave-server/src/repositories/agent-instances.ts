import type { DatabaseSync } from 'node:sqlite';
import type { AgentInstanceRecord, AgentInstanceStatus, ExecutionMode } from '../runtime/protocol.js';

export type HeadlessBinding = 'unsettled' | 'exited' | 'none';

/**
 * agent_instances 表仓储（daemon 是唯一 writer——agent-runtime-host-design.md
 * §6.2：Host 不开第二个 SQLite 连接，所有落库都从 daemon 走）。
 */

export interface NewAgentInstance {
  id: string;
  projectId: number;
  harness: string;
  executionMode: ExecutionMode;
  workingDirectory: string;
  command: string;
  /** launch 条目回指（launch 域实例带；其余缺席）。 */
  launchEntryId?: string;
}

export class AgentInstanceRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(row: NewAgentInstance): void {
    this.db
      .prepare(
        `INSERT INTO agent_instances (id, project_id, harness, status, execution_mode, working_directory, command, launch_entry_id, created_at)
         VALUES (?, ?, ?, 'created', ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.projectId,
        row.harness,
        row.executionMode,
        row.workingDirectory,
        row.command,
        row.launchEntryId ?? null,
        new Date().toISOString(),
      );
  }

  get(id: string): AgentInstanceRecord | null {
    const row = this.db.prepare('SELECT * FROM agent_instances WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? fromRow(row) : null;
  }

  listByProject(projectId: number): AgentInstanceRecord[] {
    return (
      this.db.prepare('SELECT * FROM agent_instances WHERE project_id = ? ORDER BY id DESC').all(projectId) as Array<Record<string, unknown>>
    ).map(fromRow);
  }

  /** 活 headless 实例按项目计数（projectId → 条数；0 不进表）。
   *  「哪些状态算一个开着终端」的判据单点在此——角标快照与 GET 共用这一份。
   *  launch 域实例不计（它们不占终端角标，2026-12-10 计划 B3）。
   *  `liveIds` 给了就只认 Host 实报的实例：Host 失联时 DB 状态会整批陈旧
   *  （对账跑不动），空集 = 一个都不算。 */
  liveHeadlessCounts(liveIds?: ReadonlySet<string>): Record<number, number> {
    const rows = this.db
      .prepare(
        `SELECT id, project_id FROM agent_instances
         WHERE execution_mode = 'headless' AND status IN ('running', 'starting') AND harness != 'process'`,
      )
      .all() as Array<{ id: string; project_id: number }>;
    const out: Record<number, number> = {};
    for (const r of rows) {
      if (liveIds && !liveIds.has(r.id)) continue;
      out[Number(r.project_id)] = (out[Number(r.project_id)] ?? 0) + 1;
    }
    return out;
  }

  /** 某项目当前活的 headless shell 实例（项目级 Web 终端重进接回用；无 → null）。 */
  liveShellOf(projectId: number): AgentInstanceRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM agent_instances
         WHERE project_id = ? AND execution_mode = 'headless' AND harness = 'shell'
           AND status IN ('running', 'starting')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? fromRow(row) : null;
  }

  /** headless 全量（对账入参：Host 报的清单与它们三向比对）。 */
  listHeadless(): AgentInstanceRecord[] {
    return (
      this.db.prepare(`SELECT * FROM agent_instances WHERE execution_mode = 'headless' ORDER BY id`).all() as Array<Record<string, unknown>>
    ).map(fromRow);
  }

  /** launch 域实例（harness='process' 字面量——非 harness 注册表成员，同 'shell' 先例）。 */
  listLaunchByProject(projectId: number): AgentInstanceRecord[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_instances WHERE project_id = ? AND harness = 'process' ORDER BY created_at ASC, id ASC`)
        .all(projectId) as Array<Record<string, unknown>>
    ).map(fromRow);
  }

  /** 活 launch 实例按条目计数（projectId+entryId → 条数；删除 409 闸与 state 面共用）。 */
  liveLaunchCountsByEntry(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT launch_entry_id AS entry, COUNT(*) AS n FROM agent_instances
         WHERE harness = 'process' AND status IN ('running', 'starting') AND launch_entry_id IS NOT NULL
         GROUP BY launch_entry_id`,
      )
      .all() as Array<{ entry: string; n: number }>;
    return new Map(rows.map((r) => [r.entry, Number(r.n)]));
  }

  /** 活 launch 实例按项目计数（projectId → 条数；项目卡火箭角标用）。 */
  liveLaunchCountsByProject(): Record<number, number> {
    const rows = this.db
      .prepare(
        `SELECT project_id, COUNT(*) AS n FROM agent_instances
         WHERE harness = 'process' AND status IN ('running', 'starting') AND launch_entry_id IS NOT NULL
         GROUP BY project_id`,
      )
      .all() as Array<{ project_id: number; n: number }>;
    const out: Record<number, number> = {};
    for (const r of rows) out[Number(r.project_id)] = Number(r.n);
    return out;
  }

  /** 已首绑会话且仍活的 headless 实例（sessionId → projectId）：Web 终端会话
   *  并进终端分组的查询面（分组键 = 项目维度的 `web:<projectId>`，见 views.ts）。
   *  未建档实例（harness_session_id 为空，agy 首条消息前）按占位约定取
   *  instanceId 当 sessionId——占位行与真行同进项目的 Runtime Host 组。 */
  liveGroupedSessions(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(harness_session_id, id) AS session_key, project_id FROM agent_instances
         WHERE execution_mode = 'headless'
           AND status IN ('running', 'starting')
           AND harness != 'process'`,
      )
      .all() as Array<{ session_key: string; project_id: number }>;
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.session_key, Number(r.project_id));
    return out;
  }

  markStarting(id: string, runtimeHostId: string, osPid: number): void {
    this.db
      .prepare(`UPDATE agent_instances SET status = CASE WHEN status = 'created' THEN 'starting' ELSE status END, runtime_host_id = ?, os_pid = ?, started_at = ? WHERE id = ?`)
      .run(runtimeHostId, osPid, new Date().toISOString(), id);
  }

  markStatus(id: string, status: AgentInstanceStatus, errorMessage?: string): void {
    this.db
      .prepare(`UPDATE agent_instances SET status = ?, error_message = ? WHERE id = ?`)
      .run(status, errorMessage ?? null, id);
  }

  /** Host 确认 started：只推进未终结的行（已退出/失败的不复活）。
   *  started 事件早于 spawn RPC 回执到达，这时行还是 created（markStarting 尚未落）。 */
  markRunning(id: string): void {
    this.db
      .prepare(`UPDATE agent_instances SET status = 'running' WHERE id = ? AND status IN ('created', 'starting')`)
      .run(id);
  }

  markExited(id: string, exitCode: number): void {
    this.db
      .prepare(`UPDATE agent_instances SET status = 'exited', exited_at = ?, exit_code = ? WHERE id = ?`)
      .run(new Date().toISOString(), exitCode, id);
  }

  markFailed(id: string, errorMessage: string): void {
    this.db
      .prepare(`UPDATE agent_instances SET status = 'failed', error_message = ?, exited_at = ? WHERE id = ?`)
      .run(errorMessage, new Date().toISOString(), id);
  }

  /**
   * headless 实例 ↔ 会话绑定（hook 旁路上报的 instanceId 归因）：首绑即定，不覆盖。
   * `force` = 同一 TUI 里 `/resume` 换会话（接班会话的 SessionStart）：进程没换、
   * 绑的会话换了——不覆盖的话实例永远挂在被切走的旧会话名下（它的退出会把实例杀错）。
   */
  bindSession(id: string, harnessSessionId: string, force = false): void {
    if (force) {
      this.db
        .prepare(`UPDATE agent_instances SET harness_session_id = ? WHERE id = ?`)
        .run(harnessSessionId, id);
      return;
    }
    this.db
      .prepare(`UPDATE agent_instances SET harness_session_id = ? WHERE id = ? AND harness_session_id IS NULL`)
      .run(harnessSessionId, id);
  }

  /** 绑定某会话且仍活的 headless 实例（会话退出连带杀进程的查询面）。 */
  liveBySession(harnessSessionId: string): AgentInstanceRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM agent_instances
           WHERE harness_session_id = ? AND execution_mode = 'headless'
             AND status IN ('running', 'starting')`,
        )
        .all(harnessSessionId) as Array<Record<string, unknown>>
    ).map(fromRow);
  }

  /** 最近一次 headless 实例的绑定形态：unsettled = 未退出（活/失联/对账 failed），
   *  exited = Host 见过它退出，none = 外部终端形态（无绑定行）。 */
  headlessBindingOf(harnessSessionId: string): HeadlessBinding {
    const row = this.db
      .prepare(
        `SELECT status FROM agent_instances
         WHERE harness_session_id = ? AND execution_mode = 'headless'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(harnessSessionId) as { status?: string } | undefined;
    if (row == null) return 'none';
    return row.status === 'exited' ? 'exited' : 'unsettled';
  }

  /** 某会话**最近一次** headless 实例是不是「没有退出记录」——会话自动拉起的形态判据。
   *  不能只认活行：重启电脑后 daemon 一连上 Host 就把旧实例行对账成 failed（早于
   *  拉起首轮扫描）。也不能认「有没有 unsettled 行」：那些 failed 旧行一直留着，之后
   *  用户重开又手动关掉（新行 exited），按旧行判就会把手动关掉的会话也拉起。
   *  exited 不算（普通会话视为用户关的终端）；带定时任务的会话另按 cron 判据放行。 */
  unsettledBySession(harnessSessionId: string): boolean {
    return this.headlessBindingOf(harnessSessionId) === 'unsettled';
  }

  /** osPid 随 Host 对账刷新；harnessSessionId 不传时保原值（对账路径不冲掉 ingest 绑上的会话）。 */
  updatePid(id: string, osPid?: number, harnessSessionId?: string): void {
    this.db
      .prepare(`UPDATE agent_instances SET os_pid = ?, harness_session_id = COALESCE(?, harness_session_id) WHERE id = ?`)
      .run(osPid ?? null, harnessSessionId ?? null, id);
  }
}

function fromRow(row: Record<string, unknown>): AgentInstanceRecord {
  return {
    id: String(row.id),
    projectId: Number(row.project_id),
    harness: String(row.harness),
    status: row.status as AgentInstanceStatus,
    executionMode: row.execution_mode as ExecutionMode,
    workingDirectory: String(row.working_directory),
    command: String(row.command),
    osPid: row.os_pid == null ? undefined : Number(row.os_pid),
    harnessSessionId: row.harness_session_id == null ? undefined : String(row.harness_session_id),
    runtimeHostId: row.runtime_host_id == null ? undefined : String(row.runtime_host_id),
    errorMessage: row.error_message == null ? undefined : String(row.error_message),
    launchEntryId: row.launch_entry_id == null ? undefined : String(row.launch_entry_id),
    createdAt: String(row.created_at),
    startedAt: row.started_at == null ? undefined : String(row.started_at),
    exitedAt: row.exited_at == null ? undefined : String(row.exited_at),
    exitCode: row.exit_code == null ? undefined : Number(row.exit_code),
  };
}
