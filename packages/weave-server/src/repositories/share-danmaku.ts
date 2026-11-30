import type { DatabaseSync } from 'node:sqlite';

/** 分享访客弹幕（见 db.ts 建表注）：追加-only，读侧按 after 增量。 */

export interface ShareDanmakuRow {
  id: number;
  shareId: string;
  sessionTitle: string;
  sender: string;
  text: string;
  createdAt: string;
}

export class ShareDanmakuRepository {
  constructor(private readonly db: DatabaseSync) {}

  add(shareId: string, sessionTitle: string, sender: string, text: string): ShareDanmakuRow {
    const createdAt = new Date().toISOString();
    const r = this.db
      .prepare('INSERT INTO share_danmaku (share_id, session_title, sender, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(shareId, sessionTitle, sender, text, createdAt);
    return { id: Number(r.lastInsertRowid), shareId, sessionTitle, sender, text, createdAt };
  }

  /** 弹幕墙：全部分享的弹幕，新→旧。 */
  listAll(limit = 100): ShareDanmakuRow[] {
    return (
      this.db
        .prepare('SELECT * FROM share_danmaku ORDER BY id DESC LIMIT ?')
        .all(limit) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /** 访客页增量：该分享 after 之后的新弹幕（升序）。 */
  listByShareAfter(shareId: string, after: number, limit = 50): ShareDanmakuRow[] {
    return (
      this.db
        .prepare('SELECT * FROM share_danmaku WHERE share_id = ? AND id > ? ORDER BY id LIMIT ?')
        .all(shareId, after, limit) as Array<Record<string, unknown>>
    ).map(toRow);
  }

  /** 弹幕墙读面别名（与 listAll 同源，语义分层）。 */
  listAllDanmaku(limit = 100): ShareDanmakuRow[] {
    return this.listAll(limit);
  }
}

function toRow(row: Record<string, unknown>): ShareDanmakuRow {
  return {
    id: Number(row.id),
    shareId: String(row.share_id),
    sessionTitle: String(row.session_title),
    sender: String(row.sender),
    text: String(row.text),
    createdAt: String(row.created_at),
  };
}
