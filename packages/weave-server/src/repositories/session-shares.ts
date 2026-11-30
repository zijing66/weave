import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * 会话只读分享：id 即链接公开标识，密码 scrypt 独立落库。访客凭据是无状态
 * HMAC cookie（见 daemon/share-auth.ts），表里只存口令材料与吊销闸。
 * note = 备注名（分享给谁的），弹窗里可改。
 */

export interface SessionShareRow {
  id: string;
  sessionId: string;
  passwordSalt: string;
  passwordHash: string;
  revoked: boolean;
  createdAt: string;
  note: string | null;
  /** 可见历史下限（创建时选的起始消息时间）；null = 不限。 */
  fromAt: string | null;
}

export class SessionShareRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(
    sessionId: string,
    passwordSalt: string,
    passwordHash: string,
    note?: string,
    fromAt?: string,
  ): SessionShareRow {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO session_shares (id, session_id, password_salt, password_hash, revoked, created_at, note, from_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(id, sessionId, passwordSalt, passwordHash, new Date().toISOString(), note ?? null, fromAt ?? null);
    return this.get(id)!;
  }

  get(id: string): SessionShareRow | undefined {
    const row = this.db.prepare('SELECT * FROM session_shares WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toRow(row) : undefined;
  }

  listBySession(sessionId: string): SessionShareRow[] {
    return (
      this.db
        .prepare('SELECT * FROM session_shares WHERE session_id = ? ORDER BY created_at DESC, id')
        .all(sessionId) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  listAll(): SessionShareRow[] {
    return (
      this.db.prepare('SELECT * FROM session_shares ORDER BY created_at DESC, id').all() as Array<
        Record<string, unknown>
      >
    ).map(toRow);
  }

  revoke(id: string): boolean {
    return (
      Number(
        this.db.prepare('UPDATE session_shares SET revoked = 1 WHERE id = ?').run(id).changes,
      ) === 1
    );
  }

  rename(id: string, note: string): boolean {
    return Number(this.db.prepare('UPDATE session_shares SET note = ? WHERE id = ?').run(note, id).changes) === 1;
  }

  remove(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM session_shares WHERE id = ?').run(id).changes) === 1;
  }

  /** 该会话的全部分享整清（会话卡片「取消全部」）：返回清掉的条数。 */
  removeBySession(sessionId: string): number {
    return Number(
      this.db.prepare('DELETE FROM session_shares WHERE session_id = ?').run(sessionId).changes,
    );
  }
}

function toRow(row: Record<string, unknown>): SessionShareRow {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    passwordSalt: String(row.password_salt),
    passwordHash: String(row.password_hash),
    revoked: Number(row.revoked) === 1,
    createdAt: String(row.created_at),
    note: row.note == null ? null : String(row.note),
    fromAt: row.from_at == null ? null : String(row.from_at),
  };
}
