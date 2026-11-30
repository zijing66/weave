/**
 * 弹幕发送限流（压测闸）：按远端 IP 的固定窗口计数——窗口内超限直接 429
 * 快速失败（不排队不做昂贵校验）；连续超限进入熔断窗（期间一律 429，窗口
 * 重置才放行一拍试探）。纯内存，daemon 单例，重启即清。
 */

const WINDOW_MS = 10_000;
/** 每窗口允许的发送数（正常聊天远低于此；压测脚本会瞬间顶满）。 */
const LIMIT = 8;
/** 连续打满 N 个窗口 → 熔断 M 个窗口。 */
const TRIP_AFTER = 3;
const COOLDOWN_WINDOWS = 6;

interface Bucket {
  count: number;
  windowStart: number;
  struck: number;
  blockedUntil: number;
}

const buckets = new Map<string, Bucket>();

export function danmakuSendAllowed(ip: string, now: number = Date.now()): boolean {
  const b = buckets.get(ip) ?? { count: 0, windowStart: now, struck: 0, blockedUntil: 0 };
  buckets.set(ip, b);
  if (now < b.blockedUntil) return false; // 熔断中：快速失败
  if (now - b.windowStart >= WINDOW_MS) {
    // 进新窗；上一窗打满则记一记「击打」，攒够即熔断
    if (b.count >= LIMIT) b.struck += 1;
    else b.struck = 0;
    if (b.struck >= TRIP_AFTER) {
      b.blockedUntil = now + COOLDOWN_WINDOWS * WINDOW_MS;
      b.struck = 0;
    }
    b.count = 0;
    b.windowStart = now;
  }
  b.count += 1;
  return b.count <= LIMIT;
}

/** 限流账 gc（挂在发送路径上顺手清，无后台定时器）。 */
export function danmakuLimitGc(now: number = Date.now()): void {
  if (buckets.size < 256) return;
  for (const [ip, b] of buckets) {
    if (now - b.windowStart > 5 * 60_000 && now >= b.blockedUntil) buckets.delete(ip);
  }
}
