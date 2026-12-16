/**
 * 弹幕广播总线（纯内存，不落库——用户裁决：弹幕只在客户端 IndexedDB
 * 里存历史，daemon 重启即清空，存活的窗口靠 SSE 失效帧继续收新弹幕）。
 *
 * 每条弹幕带「纪元:seq」复合游标：seq 是 daemon 进程内自增，**重启归零**——
 * 客户端拿着旧进程的 seq 来拉增量会把新账当旧账跳过（或反之全量重放），所以
 * 游标必须绑进程纪元（随机四字节）：纪元变了客户端整账重来（本地历史清掉重拉）。
 * 窗口 5000 条 / 24 小时（「没有本地偏移量时只加载近 24h」的取数上限），账自己滚动。
 */

import { randomBytes } from 'node:crypto';

/** 弹幕外观（后端广播时一次随机、各端统一渲染）：c=色板索引（前端按主题映射
 *  真值）、s=字号档、y=纵向位置（视口高度百分比 8–92）、o=透明度、v=速度档。 */
export interface DanmakuStyle {
  c: number;
  s: number;
  y: number;
  o: number;
  v: number;
}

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
  style: DanmakuStyle;
}

const WINDOW = 5000;
const TTL_MS = 24 * 60 * 60_000;

const epoch = randomBytes(4).toString('hex');
let nextSeq = 1;
const rows: ShareDanmaku[] = [];

export function danmakuEpoch(): string {
  return epoch;
}

/** 外观随机档位：6 色 / 6 字号 / 纵向 8–92% / 透明度 0.55–0.8 / 速度 4 档。 */
function randomStyle(): DanmakuStyle {
  return {
    c: randomInt(6),
    s: randomInt(6),
    y: 8 + randomInt(85),
    o: 55 + randomInt(26),
    v: randomInt(4),
  };
}
function randomInt(n: number): number {
  return randomBytes(1)[0]! % n;
}

export function broadcastDanmaku(shareId: string, sessionTitle: string, sender: string, text: string, now: string = new Date().toISOString()): ShareDanmaku {
  const row: ShareDanmaku = { seq: nextSeq++, epoch, shareId, sessionTitle, sender, text, at: now, style: randomStyle() };
  rows.push(row);
  const cutoff = Date.now() - TTL_MS;
  while (rows.length > WINDOW || (rows.length > 0 && Date.parse(rows[0]!.at) < cutoff)) rows.shift();
  return row;
}

/** 该分享 after 之后的新弹幕（升序；全局弹幕（''）对所有分享可见）。
 *  客户端纪元对不上 = 它的游标是上个进程的，回该分享可见的全量（它自会重置本地账）。 */
export function recentDanmaku(shareId: string, after: number, clientEpoch: string | null): ShareDanmaku[] {
  const visible = rows.filter((r) => r.shareId === '' || r.shareId === shareId);
  if (clientEpoch != null && clientEpoch !== epoch) return visible;
  return visible.filter((r) => r.seq > after);
}

/** 主框：全部弹幕（新→旧）。带 after+纪元且纪元匹配 = 只回增量（新→旧）；
 *  纪元对不上/未带 = 回全量（近 24h 窗口）。 */
export function allRecentDanmaku(after?: number, clientEpoch?: string | null): ShareDanmaku[] {
  if (after != null && clientEpoch != null && clientEpoch === epoch) {
    return rows.filter((r) => r.seq > after).reverse();
  }
  return [...rows].reverse();
}
