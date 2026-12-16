import { apiFetch } from './client';

/** 会话只读分享（管理面）：创建回一次性密码；访客面走 /share/<id>/* 裸 fetch
 *  （访客页不套认证门，401 不该把主应用打到登录页）。 */

export interface ShareRow {
  id: string;
  sessionId: string;
  title: string;
  revoked: boolean;
  createdAt: string;
  /** 备注名（分享给谁的），弹窗里可改。 */
  note: string | null;
  /** 可见历史下限（创建时选的起始消息时间）；null = 不限。 */
  fromAt: string | null;
  /** 正被观看的访客数（90s 内有观看动作）。 */
  viewers: number;
}

export interface ShareCreateResult {
  shareId: string;
  /** 明文只此一次（创建回执）；之后只有吊销重建。 */
  password: string;
  createdAt: string;
  note: string | null;
}

/** 弹幕外观（后端广播时一次随机、各端统一渲染）；旧 daemon 行可能缺——前端哈希兜底。 */
export interface DanmakuStyle {
  /** 色板索引（前端按主题映射真值）。 */
  c: number;
  /** 字号档。 */
  s: number;
  /** 纵向位置（视口高度百分比）。 */
  y: number;
  /** 透明度（百分数 55–80）。 */
  o: number;
  /** 速度档。 */
  v: number;
}

export interface ShareDanmakuRow {
  seq: number;
  /** 游标纪元（daemon 进程标识）：重启即换——本地历史绑纪元，换了整账重拉。 */
  epoch: string;
  shareId: string;
  sessionTitle: string;
  sender: string;
  text: string;
  at: string;
  style?: DanmakuStyle;
}

export const shareApi = {
  createShare: (sessionId: string, note?: string, fromAt?: string): Promise<ShareCreateResult> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/share`, {
      method: 'POST',
      body: JSON.stringify({ note, fromAt }),
    }),
  listShares: (): Promise<{ shares: ShareRow[] }> => apiFetch('/shares'),
  /** 重命名（备注：分享给谁的）。 */
  renameShare: (id: string, note: string): Promise<{ ok: boolean }> =>
    apiFetch(`/shares/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ note }) }),
  revokeShare: (id: string): Promise<{ ok: boolean }> =>
    apiFetch(`/shares/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** 该会话全部分享整清（会话卡片「取消全部」）。 */
  revokeSessionShares: (sessionId: string): Promise<{ removed: number }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/shares`, { method: 'DELETE' }),
  /** 全局弹幕流（新→旧）。带 after+epoch（纪元匹配）只回增量；否则回近 24h 窗口全量。 */
  listDanmaku: (opts?: { after?: number; epoch?: string }): Promise<{ epoch: string; danmaku: ShareDanmakuRow[] }> => {
    const params = new URLSearchParams();
    if (opts?.after !== undefined) params.set('after', String(opts.after));
    if (opts?.epoch) params.set('epoch', opts.epoch);
    const qs = params.toString();
    return apiFetch(`/shares/danmaku${qs ? `?${qs}` : ''}`);
  },
  /** 主框发弹幕：一条全局消息（所有分享会话都看见同一条）。 */
  sendDanmaku: (text: string, opts?: { sender?: string }): Promise<{ danmaku: ShareDanmakuRow[] }> =>
    apiFetch('/shares/danmaku', {
      method: 'POST',
      body: JSON.stringify({ text, sender: opts?.sender }),
    }),
};
