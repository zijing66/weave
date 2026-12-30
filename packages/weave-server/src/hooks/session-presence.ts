/**
 * 会话页面在场心跳：dashboard 打开某会话对话时持续上报，内存压力回收据此
 * 保护「人正在看」的会话（即使 lastSeenAt 已超空闲窗）。
 */
export const SESSION_PRESENCE_TTL_MS = 5 * 60_000;

const PRUNE_THRESHOLD = 2000;
const viewedAt = new Map<string, number>();

export function touchSessionActive(sessionId: string, at: number = Date.now()): void {
  viewedAt.set(sessionId, at);
  if (viewedAt.size > PRUNE_THRESHOLD) {
    const cutoff = at - SESSION_PRESENCE_TTL_MS * 4;
    for (const [id, ts] of viewedAt) {
      if (ts < cutoff) viewedAt.delete(id);
    }
  }
}

export function isSessionActivelyViewed(
  sessionId: string,
  now: number = Date.now(),
  ttlMs: number = SESSION_PRESENCE_TTL_MS,
): boolean {
  const at = viewedAt.get(sessionId);
  return at !== undefined && now - at <= ttlMs;
}
