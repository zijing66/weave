import type { MessageKey } from '@/i18n/dict';

/** tips 的「面」：boot = 启动页（BootSplash），conv = 对话加载蒙版（SessionMessages），
 *  login = 登录页轮播（LoginPage）。加面 = 本联合加项 + dict/tips.ts 加条目 +
 *  消费组件传新面。 */
export type TipSurface = 'boot' | 'conv' | 'login';

export interface Tip {
  /** 文案键（dict/tips.ts）；拼错或漏加 = 编译失败。 */
  key: MessageKey;
  /** 归属面（可多面）：一条通用 tip 能同时进几个面的候选池。 */
  surfaces: TipSurface[];
}

/** 全站 tips 单点表（平表 + 面标记，同单点表范式）：加条目 =
 *  这里加一行 + dict 加一对 zh/en，两处。通用条目 surfaces 给多面——
 *  boot/login 两个轮播面共享全量适用池。 */
export const TIPS: readonly Tip[] = [
  // 首批（机制落地时写的 23 条）
  { key: 'tips.boot.1', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.2', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.3', surfaces: ['boot'] },
  { key: 'tips.boot.4', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.5', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.6', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.7', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.8', surfaces: ['boot'] },
  { key: 'tips.conv.1', surfaces: ['conv'] },
  { key: 'tips.conv.2', surfaces: ['conv'] },
  { key: 'tips.conv.3', surfaces: ['conv'] },
  { key: 'tips.conv.4', surfaces: ['conv'] },
  { key: 'tips.conv.5', surfaces: ['conv'] },
  { key: 'tips.conv.6', surfaces: ['conv'] },
  { key: 'tips.conv.7', surfaces: ['conv'] },
  { key: 'tips.conv.8', surfaces: ['conv'] },
  { key: 'tips.conv.9', surfaces: ['conv'] },
  { key: 'tips.login.1', surfaces: ['login'] },
  { key: 'tips.login.2', surfaces: ['login'] },
  { key: 'tips.login.3', surfaces: ['login'] },
  { key: 'tips.login.4', surfaces: ['login', 'boot'] },
  { key: 'tips.login.5', surfaces: ['login', 'boot'] },
  { key: 'tips.login.6', surfaces: ['login'] },
  // 扩池批（全站盘点 2026-12-06）
  { key: 'tips.boot.9', surfaces: ['boot'] },
  { key: 'tips.boot.10', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.11', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.12', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.13', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.14', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.15', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.16', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.17', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.18', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.19', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.20', surfaces: ['boot'] },
  { key: 'tips.boot.21', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.22', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.23', surfaces: ['boot'] },
  { key: 'tips.boot.24', surfaces: ['boot', 'conv'] },
  { key: 'tips.conv.10', surfaces: ['conv'] },
  { key: 'tips.conv.11', surfaces: ['conv'] },
  { key: 'tips.conv.12', surfaces: ['conv'] },
  { key: 'tips.conv.13', surfaces: ['conv'] },
  { key: 'tips.conv.14', surfaces: ['conv'] },
  { key: 'tips.conv.15', surfaces: ['conv'] },
  { key: 'tips.conv.16', surfaces: ['conv'] },
  { key: 'tips.conv.17', surfaces: ['conv'] },
  { key: 'tips.conv.18', surfaces: ['conv'] },
  { key: 'tips.conv.19', surfaces: ['conv'] },
  { key: 'tips.conv.20', surfaces: ['conv'] },
  { key: 'tips.conv.21', surfaces: ['conv'] },
  { key: 'tips.conv.22', surfaces: ['conv'] },
  { key: 'tips.login.7', surfaces: ['login'] },
  { key: 'tips.login.8', surfaces: ['login', 'boot'] },
  { key: 'tips.login.9', surfaces: ['login', 'boot'] },
  { key: 'tips.login.10', surfaces: ['login', 'boot'] },
  { key: 'tips.login.11', surfaces: ['login'] },
  { key: 'tips.login.12', surfaces: ['login', 'boot'] },
  { key: 'tips.login.13', surfaces: ['login'] },
  { key: 'tips.login.14', surfaces: ['login', 'boot'] },
  // 网关档案批（2026-12-07）
  { key: 'tips.boot.25', surfaces: ['boot', 'login'] },
  // MCP Apps widget 批（2026-12-08）
  { key: 'tips.boot.26', surfaces: ['boot', 'conv'] },
  // launch 条目域批（2026-12-11）
  { key: 'tips.boot.27', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.28', surfaces: ['boot', 'login'] },
  // 通知发送面批（2026-12-13）
  { key: 'tips.boot.29', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.31', surfaces: ['boot', 'conv'] },
  { key: 'tips.boot.30', surfaces: ['boot', 'login'] },
  // 卡片时机 cardAt 批（2026-12-15）
  { key: 'tips.boot.32', surfaces: ['boot', 'login'] },
  // 会话列表名称过滤批（2026-12-16）
  { key: 'tips.boot.33', surfaces: ['boot', 'login'] },
  // 系统分享目标批（2026-12-18）
  { key: 'tips.boot.34', surfaces: ['boot', 'login'] },
  { key: 'tips.boot.35', surfaces: ['boot', 'login'] },
  // 会话文字筛选批（2026-12-31）
  { key: 'tips.conv.23', surfaces: ['conv'] },
];

const poolOf = (surface: TipSurface): Tip[] => TIPS.filter((tip) => tip.surfaces.includes(surface));

/** 上次取过的 key（按面各记一条）：连续两次弹面时避开上一次，重抽一次即止。 */
const lastPicked: Partial<Record<TipSurface, MessageKey>> = {};

/** 该面随机取一条；上次取过的重抽一次（池 = 1 时就用它）。
 *  给「挂载取一条」的场景用（boot / conv）——离散曝光，随机即可。 */
export function pickTip(surface: TipSurface): Tip {
  const pool = poolOf(surface);
  const first = pool[Math.floor(Math.random() * pool.length)];
  if (first.key !== lastPicked[surface] || pool.length === 1) {
    lastPicked[surface] = first.key;
    return first;
  }
  const second = pool[Math.floor(Math.random() * pool.length)];
  lastPicked[surface] = second.key;
  return second;
}

/** 轮播游标：每面一份洗过的池 + 位置，走完一圈重洗——圈内全覆盖、圈间次序不同。 */
const carousels: Partial<Record<TipSurface, { order: Tip[]; i: number }>> = {};

/** 该面取下一条（顺序轮换）：给常驻轮播的场景用（login）——随机连抽会重复，
 *  顺序圈转保证盯久了每条都露脸。 */
export function nextTip(surface: TipSurface): Tip {
  let c = carousels[surface];
  const pool = poolOf(surface);
  if (!c || c.order.length !== pool.length) {
    c = { order: [...pool], i: 0 };
    for (let i = c.order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [c.order[i], c.order[j]] = [c.order[j], c.order[i]];
    }
    carousels[surface] = c;
  }
  if (c.i >= c.order.length) {
    c.i = 0;
    // 尾处重洗：避开刚出过的那条打头，圈与圈之间不接同一条
    for (let k = c.order.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [c.order[k], c.order[j]] = [c.order[j], c.order[k]];
    }
    if (c.order.length > 1 && c.order[0].key === lastPicked[surface]) {
      [c.order[0], c.order[1]] = [c.order[1], c.order[0]];
    }
  }
  const tip = c.order[c.i++];
  lastPicked[surface] = tip.key;
  return tip;
}
