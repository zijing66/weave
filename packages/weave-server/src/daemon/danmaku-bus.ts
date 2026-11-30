/**
 * 弹幕广播总线（纯内存，不落库——用户裁决：弹幕只在客户端 sessionStorage
 * 里存历史，daemon 重启即清空，存活的窗口靠轮询继续收新弹幕）。
 *
 * 每条弹幕带全局自增 seq（增量拉取游标）与发时刻的会话标题快照（主框按它
 * 标来源）。窗口 200 条 / 10 分钟，广播语义足够，账自己滚动。
 */

export interface ShareDanmaku {
  seq: number;
  shareId: string;
  sessionTitle: string;
  sender: string;
  text: string;
  at: string;
}

const WINDOW = 200;
const TTL_MS = 10 * 60_000;

let nextSeq = 1;
const rows: ShareDanmaku[] = [];

export function broadcastDanmaku(shareId: string, sessionTitle: string, sender: string, text: string, now: string = new Date().toISOString()): ShareDanmaku {
  const row: ShareDanmaku = { seq: nextSeq++, shareId, sessionTitle, sender, text, at: now };
  rows.push(row);
  const cutoff = Date.now() - TTL_MS;
  while (rows.length > WINDOW || (rows.length > 0 && Date.parse(rows[0]!.at) < cutoff)) rows.shift();
  return row;
}

/** 该分享 after 之后的新弹幕（升序）。 */
export function recentDanmaku(shareId: string, after: number): ShareDanmaku[] {
  return rows.filter((r) => r.shareId === shareId && r.seq > after);
}

/** 主框：全部弹幕（新→旧）。 */
export function allRecentDanmaku(): ShareDanmaku[] {
  return [...rows].reverse();
}
