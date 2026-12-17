import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  parseNodes,
  toOrchestration,
  type OrchestrationEdge,
  type OrchestrationNode,
  type OrchestrationRow,
} from './orchestration-model.js';

export * from './orchestration-model.js';
export * from './orchestration-runs.js';

function newToken(): string {
  return randomBytes(18).toString('base64url');
}

/** 编排定义域：节点/边/触发配置全在行（引擎只有 run 的内存态）。 */
export class OrchestrationRepository {
  constructor(private readonly db: DatabaseSync) {}

  insert(input: {
    name: string;
    projectId: number;
    startText: string;
    nodes: OrchestrationNode[];
    edges: OrchestrationEdge[];
    enabled?: boolean;
    cron?: string | null;
  }): OrchestrationRow {
    const now = new Date().toISOString();
    const nodes = assignNodeTokens(this.db, input.nodes, input.edges);
    const result = this.db
      .prepare(
        `INSERT INTO orchestrations
           (name, project_id, start_text, nodes, edges, enabled, cron, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.projectId,
        input.startText,
        JSON.stringify(nodes),
        JSON.stringify(input.edges),
        input.enabled === false ? 0 : 1,
        input.cron ?? null,
        now,
        now,
      );
    return this.getById(Number(result.lastInsertRowid))!;
  }

  getById(id: number): OrchestrationRow | undefined {
    const row = this.db.prepare('SELECT * FROM orchestrations WHERE id = ?').get(id);
    return row ? toOrchestration(row) : undefined;
  }

  /** webhook 入口的 token → 编排 + 节点 id（nodes JSON 无索引，全表扫——量小）。 */
  getByNodeToken(token: string): { row: OrchestrationRow; nodeId: string } | undefined {
    for (const row of this.list()) {
      const hit = row.nodes.find((n) => n.kind === 'webhook' && n.webhookToken === token);
      if (hit) return { row, nodeId: hit.id };
    }
    return undefined;
  }

  list(): OrchestrationRow[] {
    return this.db.prepare('SELECT * FROM orchestrations ORDER BY id').all().map(toOrchestration);
  }

  listByProject(projectId: number): OrchestrationRow[] {
    return this.db
      .prepare('SELECT * FROM orchestrations WHERE project_id = ? ORDER BY id')
      .all(projectId)
      .map(toOrchestration);
  }

  update(
    id: number,
    patch: {
      name?: string;
      projectId?: number;
      startText?: string;
      nodes?: OrchestrationNode[];
      edges?: OrchestrationEdge[];
      enabled?: boolean;
      cron?: string | null;
    },
  ): OrchestrationRow | undefined {
    const row = this.getById(id);
    if (!row) return undefined;
    const nodes = assignNodeTokens(
      this.db,
      patch.nodes ?? row.nodes,
      patch.edges ?? row.edges,
    );
    this.db
      .prepare(
        `UPDATE orchestrations
            SET name = ?, project_id = ?, start_text = ?, nodes = ?, edges = ?, enabled = ?, cron = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        patch.name ?? row.name,
        patch.projectId ?? row.projectId,
        patch.startText ?? row.startText,
        JSON.stringify(nodes),
        JSON.stringify(patch.edges ?? row.edges),
        (patch.enabled ?? row.enabled) ? 1 : 0,
        patch.cron === undefined ? row.cron : patch.cron,
        new Date().toISOString(),
        id,
      );
    return this.getById(id);
  }

  setCronFired(id: number, minute: string): void {
    this.db.prepare('UPDATE orchestrations SET last_cron_at = ? WHERE id = ?').run(minute, id);
  }

  /** 换某枚 webhook 入口节点的 token（旧 token 即刻作废）。 */
  rotateNodeToken(id: number, nodeId: string): string | null {
    const row = this.getById(id);
    if (!row) return null;
    const target = row.nodes.find((n) => n.id === nodeId && n.kind === 'webhook');
    if (!target) return null;
    const taken = this.allTokens();
    let token = newToken();
    while (taken.has(token)) token = newToken();
    const nodes = row.nodes.map((n) => (n.id === nodeId ? { ...n, webhookToken: token } : n));
    this.db
      .prepare('UPDATE orchestrations SET nodes = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(nodes), new Date().toISOString(), id);
    return token;
  }

  /** 全库现役 token（行内 + 各节点），新 token 查重用。 */
  private allTokens(): Set<string> {
    const taken = new Set<string>();
    for (const row of this.list()) {
      for (const n of row.nodes) if (n.webhookToken) taken.add(n.webhookToken);
    }
    return taken;
  }

  /** 删定义（运行日志保留：日志表已去规范化编排名与项目 id）。 */
  deleteById(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM orchestrations WHERE id = ?').run(id).changes) === 1;
  }

  /** 删会话连带清定义（任一 session 节点命中）。 */
  deleteMentioningSession(sessionId: string): number {
    const doomed = this.list().filter((row) =>
      row.nodes.some((n) => n.kind === 'session' && n.id === sessionId),
    );
    return this.deleteAll(doomed);
  }

  deleteByProject(projectId: number): number {
    return this.deleteAll(this.listByProject(projectId));
  }

  private deleteAll(rows: OrchestrationRow[]): number {
    const del = this.db.prepare('DELETE FROM orchestrations WHERE id = ?');
    return rows.reduce((n, row) => n + Number(del.run(row.id).changes), 0);
  }
}

/**
 * 给 webhook 入口节点补 token（缺才发，已有保留），全库查重。入口 = 无入边的
 * webhook 节点；出口节点（有入边）不需要 token。返回定稿后的节点数组。
 */
function assignNodeTokens(
  db: DatabaseSync,
  nodes: readonly OrchestrationNode[],
  edges: readonly OrchestrationEdge[],
): OrchestrationNode[] {
  const hasIn = new Set(edges.map((e) => e.to));
  const taken = new Set<string>();
  try {
    for (const row of db.prepare('SELECT nodes FROM orchestrations').all()) {
      for (const n of parseNodes((row as { nodes: unknown }).nodes)) {
        if (n.webhookToken) taken.add(n.webhookToken);
      }
    }
  } catch {
    // 表还没建（首启 SCHEMA 之前不会走到这里）；查重尽力而为
  }
  return nodes.map((n) => {
    if (n.kind !== 'webhook' || n.webhookToken || hasIn.has(n.id)) return n;
    let token = newToken();
    while (taken.has(token)) token = newToken();
    taken.add(token);
    return { ...n, webhookToken: token };
  });
}
