/**
 * 弹幕广播总线（纯内存，不落库——用户裁决：弹幕只在客户端 IndexedDB
 * 里存历史，daemon 重启即清空，存活的窗口靠轮询继续收新弹幕）。
 *
 * 每条弹幕带「纪元:seq」复合游标：seq 是 daemon 进程内自增，**重启归零**——
 * 客户端拿着旧进程的 seq 来拉增量会把新账当旧账跳过（或反之全量重放），所以
 * 游标必须绑进程纪元（随机四字节）：纪元变了客户端整账重来（本地历史清掉重拉，
 * 量小——服务端账本来就只滚 10 分钟）。窗口 200 条 / 10 分钟，账自己滚动。
 */

import { randomBytes } from 'node:crypto';

export interface ShareDanmaku {
  seq: number;
  /** 游标纪元（daemon 进程标识）：重启即换，旧纪元的 seq 不再有意义。 */
  epoch: string;
  /** 目标分享 id；'' = 全局弹幕（主框发的，所有分享会话都看得见这一条）。 */
  shareId: string;
  sessionTitle: string;
  sender: string;
  text: string;
  at: string;
}

const WINDOW = 200;
const TTL_MS = 10 * 60_000;

const epoch = randomBytes(4).toString('hex');
let nextSeq = 1;
const rows: ShareDanmaku[] = [];

export function danmakuEpoch(): string {
  return epoch;
}

export function broadcastDanmaku(shareId: string, sessionTitle: string, sender: string, text: string, now: string = new Date().toISOString()): ShareDanmaku {
  const row: ShareDanmaku = { seq: nextSeq++, epoch, shareId, sessionTitle, sender, text, at: now };
  rows.push(row);
  const cutoff = Date.now() - TTL_MS;
  while (rows.length > WINDOW || (rows.length > 0 && Date.parse(rows[0]!.at) < cutoff)) rows.shift();
  return row;
}

/** 该分享 after 之后的新弹幕（升序；全局弹幕（''）对所有分享可见）。
 *  客户端纪元对不上 = 它的游标是上个进程的，回全量（它自会重置本地账）。 */
export function recentDanmaku(shareId: string, after: number, clientEpoch: string | null): ShareDanmaku[] {
  if (clientEpoch != null && clientEpoch !== epoch) return [...rows];
  return rows.filter((r) => (r.shareId === '' || r.shareId === shareId) && r.seq > after);
}

/** 主框：全部弹幕（新→旧）。 */
export function allRecentDanmaku(): ShareDanmaku[] {
  return [...rows].reverse();
}
