import { apiFetch } from './client';

/** 会话只读分享（管理面）：创建回一次性密码；访客面走 /share/<id>/* 裸 fetch
 *  （访客页不套认证门，401 不该把主应用打到登录页）。 */

export interface ShareRow {
  id: string;
  sessionId: string;
  title: string;
  revoked: boolean;
  createdAt: string;
  /** 正被观看的访客数（90s 内有观看动作）。 */
  viewers: number;
}

export interface ShareCreateResult {
  shareId: string;
  /** 明文只此一次（创建回执）；之后只有吊销重建。 */
  password: string;
  createdAt: string;
}

export interface ShareDanmakuRow {
  seq: number;
  shareId: string;
  sessionTitle: string;
  sender: string;
  text: string;
  at: string;
}

export const shareApi = {
  createShare: (sessionId: string): Promise<ShareCreateResult> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/share`, { method: 'POST' }),
  listShares: (): Promise<{ shares: ShareRow[] }> => apiFetch('/shares'),
  revokeShare: (id: string): Promise<{ ok: boolean }> =>
    apiFetch(`/shares/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** 全局弹幕流（新→旧）。 */
  listDanmaku: (): Promise<{ danmaku: ShareDanmakuRow[] }> => apiFetch('/shares/danmaku'),
  /** 主框发弹幕：广播到全部有效分享（targetShareId 指定 = 只推该会话）。 */
  sendDanmaku: (text: string, opts?: { sender?: string; targetShareId?: string }): Promise<{ danmaku: ShareDanmakuRow[] }> =>
    apiFetch('/shares/danmaku', {
      method: 'POST',
      body: JSON.stringify({ text, sender: opts?.sender, targetShareId: opts?.targetShareId }),
    }),
};
