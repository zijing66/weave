import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/**
 * 会话分享的访客凭据：**无状态 HMAC cookie**（`weave_share=<exp>.<hmac>`，
 * 签名串绑定 shareId——一枚 cookie 只开一个分享）。短 TTL 滑动续期：访客页
 * 定时 heartbeat，不续期 cookie 过期 = 数据面 401，推送自然断流。
 *
 * 「正在观看」账是纯内存 Map（shareId → viewerId → lastSeenAt）：心跳与数据
 * 拉取都刷它，重启归零、随访客下一拍自动重建（≤60s 自愈，纯显示计数不落盘）。
 */

export const SHARE_COOKIE = 'weave_share';
/** 滑动 TTL：访客页 60s 一拍心跳，10 分钟不续即失效。 */
export const SHARE_TTL_MS = 10 * 60_000;

export interface ShareSession {
  /** 签发方提供的 sessionSecret（AuthService 的 auth.json 同源）。 */
  sessionSecret: string;
}

export function hashSharePassword(plain: string, salt?: string): { salt: string; hash: string } {
  const s = salt ?? randomBytes(16).toString('hex');
  return { salt: s, hash: scryptSync(plain, s, 64).toString('hex') };
}

export function verifySharePassword(
  plain: string,
  salt: string,
  hash: string,
  now: number = Date.now(),
): boolean {
  void now;
  const left = Buffer.from(scryptSync(plain, salt, 64).toString('hex'));
  const right = Buffer.from(hash);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function shareCookie(value: string): string {
  return `${SHARE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SHARE_TTL_MS / 1000)}`;
}

export function clearedShareCookie(): string {
  return `${SHARE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export const VIEWER_COOKIE = 'weave_viewer';

/** 观看者标识 cookie（非凭据，只为观看数按人计）：长期有效，访客换密码重进不换人。 */
export function viewerCookie(value: string): string {
  return `${VIEWER_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${180 * 24 * 3600}`;
}

export function viewerIdOf(headers: IncomingHttpHeaders): string | null {
  return readCookie(headers.cookie, VIEWER_COOKIE) ?? null;
}

function sign(secret: string, shareId: string, exp: number): string {
  return createHmac('sha256', secret).update(`weave-share:${shareId}:${exp}`).digest('hex');
}

/** 签发绑定 shareId 的访客 cookie 值：`<exp>.<shareId>.<hmac>`（shareId 编进
 *  值里——校验时不用逐行猜它开的是哪个分享）。 */
export function issueShareSession(secret: string, shareId: string, now: number = Date.now()): string {
  const exp = now + SHARE_TTL_MS;
  return `${exp}.${shareId}.${sign(secret, shareId, exp)}`;
}

/** 校验访客 cookie：未过期且签名对该 shareId 成立。 */
export function verifyShareSession(
  secret: string,
  shareId: string,
  value: string | undefined,
  now: number = Date.now(),
): boolean {
  const access = parseShareValue(secret, value, now);
  return access !== null && access.shareId === shareId;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function parseShareValue(
  secret: string,
  value: string | undefined,
  now: number,
): { shareId: string } | null {
  if (!value) return null;
  const dot = value.indexOf('.');
  if (dot <= 0) return null;
  const exp = Number(value.slice(0, dot));
  if (!Number.isFinite(exp) || exp <= now) return null;
  const rest = value.slice(dot + 1);
  const mid = rest.indexOf('.');
  if (mid <= 0) return null;
  const shareId = rest.slice(0, mid);
  const given = rest.slice(mid + 1);
  const expected = sign(secret, shareId, exp);
  const g = Buffer.from(given);
  const w = Buffer.from(expected);
  if (g.length !== w.length || !timingSafeEqual(g, w)) return null;
  return { shareId };
}

/** 从请求头取访客凭据（未认证 = null）。 */
export function shareAccessOf(
  secret: string,
  headers: IncomingHttpHeaders,
  now: number = Date.now(),
): { shareId: string } | null {
  return parseShareValue(secret, readCookie(headers.cookie, SHARE_COOKIE), now);
}

// ---- 在观看账（纯内存；daemon 单例） ----

/** shareId → (viewerId → lastSeenAt)。按观看者计（不是按 share 一格），
 *  多人同看同一分享才数得出 2、3；viewerId = 服务端签发的随机标识，
 *  login/heartbeat 续期时换发，访客页原样带回。 */
const viewers = new Map<string, Map<string, number>>();

/** 记一拍观看（heartbeat / 数据拉取都调）。 */
export function touchViewer(shareId: string, viewerId: string, now: number = Date.now()): void {
  let per = viewers.get(shareId);
  if (!per) {
    per = new Map();
    viewers.set(shareId, per);
  }
  per.set(viewerId, now);
}

/** 近 windowMs 内有观看动作的 shareId → 人数（角标现算面）。 */
export function activeViewers(windowMs = 90_000, now: number = Date.now()): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, per] of viewers) {
    for (const [vid, at] of per) {
      if (now - at <= windowMs) out.set(id, (out.get(id) ?? 0) + 1);
      else per.delete(vid);
    }
    if (per.size === 0) viewers.delete(id);
  }
  return out;
}

/** 新观看者标识（login 成功与每次 heartbeat 续期时签发，cookie 原样带回）。 */
export function newViewerId(): string {
  return randomBytes(8).toString('hex');
}
