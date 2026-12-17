import type { DatabaseSync } from 'node:sqlite';
import {
  emptyState,
  toRun,
  type OrchestrationRunRow,
  type OrchestrationRunState,
  type OrchestrationRunStatus,
  type OrchestrationTrigger,
} from './orchestration-model.js';

/** 编排日志保留口径（自动清理的唯一常量出处）：超期或超出每编排上限即删。 */
export const ORCH_RUN_RETENTION_DAYS = 7;
export const ORCH_RUN_KEEP_PER_ORCH = 100;

/** 运行日志域：一次触发一行，跨编排/跨项目统一查询 + 保留期清理。 */
export class OrchestrationRunRepository {
  constructor(private readonly db: DatabaseSync) {}

  insert(input: {
    orchestrationId: number;
    orchestrationName: string;
    projectId: number;
    trigger: OrchestrationTrigger;
  }): OrchestrationRunRow {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO orchestration_runs
           (orchestration_id, orchestration_name, project_id, trigger, status, deliveries, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', 0, ?, ?, ?)`,
      )
      .run(
        input.orchestrationId,
        input.orchestrationName,
        input.projectId,
        input.trigger,
        JSON.stringify(emptyState()),
        now,
        now,
      );
    return this.getById(Number(result.lastInsertRowid))!;
  }

  getById(id: number): OrchestrationRunRow | undefined {
    const row = this.db.prepare('SELECT * FROM orchestration_runs WHERE id = ?').get(id);
    return row ? toRun(row) : undefined;
  }

  listRunning(): OrchestrationRunRow[] {
    return this.db
      .prepare(`SELECT * FROM orchestration_runs WHERE status = 'running' ORDER BY id`)
      .all()
      .map(toRun);
  }

  /** 日志视图：id 倒序、`before` 向前翻页（多取一条判有没有下一页）。 */
  query(q: {
    orchestrationId?: number;
    projectId?: number;
    status?: string;
    text?: string;
    before?: number;
    limit?: number;
  }): { runs: OrchestrationRunRow[]; nextBefore: number | null } {
    const limit = Math.min(Math.max(q.limit ?? 30, 1), 200);
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.orchestrationId != null) {
      where.push('orchestration_id = ?');
      args.push(q.orchestrationId);
    }
    if (q.projectId != null) {
      where.push('project_id = ?');
      args.push(q.projectId);
    }
    if (q.status) {
      where.push('status = ?');
      args.push(q.status);
    }
    if (q.text) {
      where.push('orchestration_name LIKE ?');
      args.push(`%${q.text}%`);
    }
    if (q.before != null) {
      where.push('id < ?');
      args.push(q.before);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM orchestration_runs ${clause} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit + 1)
      .map(toRun);
    const page = rows.slice(0, limit);
    return { runs: page, nextBefore: rows.length > limit ? page[page.length - 1].id : null };
  }

  updateState(id: number, state: OrchestrationRunState, deliveries: number): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE orchestration_runs SET state = ?, deliveries = ?, updated_at = ?
              WHERE id = ? AND status = 'running'`,
          )
          .run(JSON.stringify(state), deliveries, new Date().toISOString(), id).changes,
      ) === 1
    );
  }

  /** 终态落定（CAS running → status）；false = 已有并发终态。 */
  finish(
    id: number,
    status: Exclude<OrchestrationRunStatus, 'running'>,
    error: string | null = null,
    state?: OrchestrationRunState,
  ): boolean {
    const now = new Date().toISOString();
    return (
      Number(
        this.db
          .prepare(
            `UPDATE orchestration_runs
                SET status = ?, error = ?, state = COALESCE(?, state), finished_at = ?, updated_at = ?
              WHERE id = ? AND status = 'running'`,
          )
          .run(status, error, state ? JSON.stringify(state) : null, now, now, id).changes,
      ) === 1
    );
  }

  /** 自动清理：冷行超期或超出每编排上限即删（running 恒保留）。返回删除数。 */
  prune(now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - ORCH_RUN_RETENTION_DAYS * 86_400_000).toISOString();
    const expired = Number(
      this.db
        .prepare(`DELETE FROM orchestration_runs WHERE status <> 'running' AND created_at < ?`)
        .run(cutoff).changes,
    );
    const overflow = Number(
      this.db
        .prepare(
          `DELETE FROM orchestration_runs
            WHERE status <> 'running' AND id IN (
              SELECT id FROM (
                SELECT id, ROW_NUMBER() OVER (PARTITION BY orchestration_id ORDER BY id DESC) AS rn
                  FROM orchestration_runs
              ) WHERE rn > ?
            )`,
        )
        .run(ORCH_RUN_KEEP_PER_ORCH).changes,
    );
    return expired + overflow;
  }

  /** 手动清空：finished 只删终态；all 连 running 一起删（调用方须先停手）。 */
  clear(scope: 'finished' | 'all', projectId?: number): number {
    const where: string[] = [];
    const args: number[] = [];
    if (scope === 'finished') where.push(`status <> 'running'`);
    if (projectId != null) {
      where.push('project_id = ?');
      args.push(projectId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return Number(this.db.prepare(`DELETE FROM orchestration_runs ${clause}`).run(...args).changes);
  }
}
