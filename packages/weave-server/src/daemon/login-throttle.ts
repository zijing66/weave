/**
 * 登录失败节流（进程内滑动窗口 + 指数退避）：对在线爆破呈平方级恶化，
 * 对正常用户无感（首败 300ms 与旧行为一致）；不锁账号——自托管单用户
 * 场景锁死主人 = 没有解锁通道，还给攻击者免费 DoS。
 *
 * 账面按 key（调用方拼：dashboard 按 IP、share 按 shareId+IP）。
 * 进程内 Map：重启清零可接受——攻击者重启窗口拿到的也只是干净退避表，
 * 密码熵不受影响；15 分钟无失败自动遗忘防无界。
 */

/** 首败延迟（与既有 FAILED_LOGIN_DELAY_MS 同值，向后兼容）。 */
export const LOGIN_THROTTLE_BASE_MS = 300;
/** 封顶：第 ~8 次失败起每次都要等满 1 分钟。 */
export const LOGIN_THROTTLE_MAX_MS = 60_000;
/** 滑动窗：窗内无失败即遗忘该 key。 */
export const LOGIN_THROTTLE_WINDOW_MS = 15 * 60_000;
/** 容量护栏：超限清最老（share 按 shareId+IP 计，正常量远够）。 */
export const LOGIN_THROTTLE_MAX_KEYS = 1000;

interface Entry {
  count: number;
  lastAt: number;
}

export class LoginThrottle {
  private readonly entries = new Map<string, Entry>();

  /** 该 key 当前应等多少毫秒（0 = 无惩罚）。 */
  penaltyMs(key: string): number {
    const e = this.entries.get(key);
    if (!e) return 0;
    if (Date.now() - e.lastAt > LOGIN_THROTTLE_WINDOW_MS) {
      this.entries.delete(key);
      return 0;
    }
    return Math.min(LOGIN_THROTTLE_BASE_MS * 2 ** (e.count - 1), LOGIN_THROTTLE_MAX_MS);
  }

  /** 记一笔：成功清零，失败 +1。 */
  record(key: string, ok: boolean): void {
    if (ok) {
      this.entries.delete(key);
      return;
    }
    const now = Date.now();
    const e = this.entries.get(key);
    if (e && now - e.lastAt <= LOGIN_THROTTLE_WINDOW_MS) {
      e.count += 1;
      e.lastAt = now;
    } else {
      if (this.entries.size >= LOGIN_THROTTLE_MAX_KEYS) {
        const oldest = [...this.entries.values()].reduce((a, b) => (a.lastAt <= b.lastAt ? a : b));
        this.entries.delete(
          [...this.entries.entries()].find(([, v]) => v === oldest)?.[0] ?? '',
        );
      }
      this.entries.set(key, { count: 1, lastAt: now });
    }
  }
}
