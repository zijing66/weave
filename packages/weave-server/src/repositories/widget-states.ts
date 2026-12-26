import type { DatabaseSync } from 'node:sqlite';

/**
 * widget_states 域（SEP-1865 setWidgetState/getWidgetState 的宿主侧落点）：
 * state 是 widget 自己写的 JSON blob（透明存储，weave 不解结构），
 * (session_id, resource_uri) 主键——数据跟着会话走，server 被删后随会话在。
 */

export interface WidgetStateRow {
  sessionId: string;
  resourceUri: string;
  state: string;
  updatedAt: string;
}

export interface WidgetInstanceRow {
  sessionId: string;
  callId: string;
  consumedAt: string;
  summary: string | null;
}

export class WidgetStateRepository {
  constructor(private readonly db: DatabaseSync) {}

  upsert(sessionId: string, resourceUri: string, state: string): WidgetStateRow {
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO widget_states (session_id, resource_uri, state, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, resource_uri) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      )
      .run(sessionId, resourceUri, state, updatedAt);
    return { sessionId, resourceUri, state, updatedAt };
  }

  get(sessionId: string, resourceUri: string): WidgetStateRow | null {
    const row = this.db
      .prepare('SELECT * FROM widget_states WHERE session_id = ? AND resource_uri = ?')
      .get(sessionId, resourceUri) as
      | { session_id: string; resource_uri: string; state: string; updated_at: string }
      | undefined;
    if (!row) return null;
    return { sessionId: row.session_id, resourceUri: row.resource_uri, state: row.state, updatedAt: row.updated_at };
  }

  /** 标记一次 MCP App 调用实例已完成用户交互（一次性封口；幂等保留首次结果）。 */
  consumeInstance(sessionId: string, callId: string, summary: string | null): WidgetInstanceRow {
    const consumedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO widget_instances (session_id, call_id, consumed_at, summary) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, call_id) DO NOTHING`,
      )
      .run(sessionId, callId, consumedAt, summary);
    return this.instance(sessionId, callId) ?? { sessionId, callId, consumedAt, summary };
  }

  instance(sessionId: string, callId: string): WidgetInstanceRow | null {
    const row = this.db
      .prepare('SELECT * FROM widget_instances WHERE session_id = ? AND call_id = ?')
      .get(sessionId, callId) as
      | { session_id: string; call_id: string; consumed_at: string; summary: string | null }
      | undefined;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      callId: row.call_id,
      consumedAt: row.consumed_at,
      summary: row.summary,
    };
  }

  instances(sessionId: string): Map<string, WidgetInstanceRow> {
    const rows = this.db
      .prepare('SELECT * FROM widget_instances WHERE session_id = ?')
      .all(sessionId) as Array<{
      session_id: string;
      call_id: string;
      consumed_at: string;
      summary: string | null;
    }>;
    return new Map(
      rows.map((row) => [
        row.call_id,
        {
          sessionId: row.session_id,
          callId: row.call_id,
          consumedAt: row.consumed_at,
          summary: row.summary,
        },
      ]),
    );
  }
}
