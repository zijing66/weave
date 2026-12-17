/** 提醒：气泡栈 + 系统通知（tag 与 dashboard 三腿同值去重）。 */

import { dataSnapshot } from './data';
import { hostWebview, postToHost } from './host';

/** 气泡栈：宠物上方一列。待答条目跟着状态常驻（问题没了才撤），
 * 其余提醒一次性——失败 6s、会话完成 10s。 */
export const bubblesEl = document.getElementById('bubbles')!;
/** 一列最多几条：窗口小，再多就盖住宠物了（超出丢最旧的）。 */
const MAX_BUBBLES = 4;
export const FAILED_TTL_MS = 6_000;
export const DONE_TTL_MS = 10_000;

interface BubbleItem {
  el: HTMLDivElement;
  /** 过期时刻（ms）；null = 跟着状态常驻。 */
  until: number | null;
  focusSessionId: string | null;
}

const bubbleItems = new Map<string, BubbleItem>();

let settingsNotifications = true;

export function setNotificationsEnabled(enabled: boolean): void {
  settingsNotifications = enabled;
}

export function notificationsEnabled(): boolean {
  return settingsNotifications;
}

/** 会话 → dashboard 对话深链：三级路由 `/p/<projectId>/tasks/<sid>` 直接落进
 *  对应项目的对话（route.ts 的唯一真源）；会话不在列表上（归属未知）才退回首页。 */
export function dashboardUrlFor(sessionId: string | null): string {
  if (!sessionId) return '/';
  const pid = dataSnapshot().sessions.find((s) => s.sessionId === sessionId)?.projectId;
  return pid != null
    ? `${location.origin}/p/${pid}/tasks/${encodeURIComponent(sessionId)}`
    : `${location.origin}/?focus=${encodeURIComponent(sessionId)}`;
}

/** 在默认浏览器里打开 dashboard：WebView2 壳内 window.open 只在壳里开新窗
 * （宿主没有 NewWindowRequested 处理，会被吞）——宿主认 `open:<url>` 走
 * Process.Start；普通浏览器调试没有 chrome.webview，退回 window.open。 */
export function openDashboard(url: string): void {
  if (hostWebview()) postToHost(`open:${url}`);
  else window.open(url, 'weave-dashboard');
}

export function upsertBubble(
  key: string,
  text: string,
  opts: { ttlMs?: number; focusSessionId?: string | null } = {},
): void {
  let item = bubbleItems.get(key);
  if (!item) {
    const el = document.createElement('div');
    el.className = 'bubble';
    el.onclick = () => {
      const sid = bubbleItems.get(key)?.focusSessionId;
      if (sid) openDashboard(dashboardUrlFor(sid));
    };
    bubblesEl.appendChild(el);
    item = { el, until: null, focusSessionId: null };
    bubbleItems.set(key, item);
    requestAnimationFrame(() => el.classList.add('show'));
  }
  item.el.textContent = text;
  item.focusSessionId = opts.focusSessionId ?? null;
  item.until = opts.ttlMs != null ? Date.now() + opts.ttlMs : null;
  while (bubblesEl.children.length > MAX_BUBBLES) {
    const oldest = bubblesEl.children[0]!;
    const keyOfOldest = [...bubbleItems.entries()].find(([, b]) => b.el === oldest)?.[0];
    if (!keyOfOldest || keyOfOldest === key) break;
    removeBubble(keyOfOldest);
  }
}

export function removeBubble(key: string): void {
  const item = bubbleItems.get(key);
  if (!item) return;
  bubbleItems.delete(key);
  item.el.classList.remove('show');
  window.setTimeout(() => item.el.remove(), 260);
}

export function bubbleKeys(): string[] {
  return [...bubbleItems.keys()];
}

export function pruneBubbles(): void {
  const now = Date.now();
  for (const [key, item] of bubbleItems) {
    if (item.until !== null && now >= item.until) removeBubble(key);
  }
}

export function startBubblePruner(): void {
  window.setInterval(pruneBubbles, 500);
}

export function notifySystem(title: string, body: string, tag: string, url: string): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body, tag });
    // 系统通知点击 → 默认浏览器落深链（WebView2 桌面通知带 onclick）
    n.onclick = () => openDashboard(url);
  } catch {
    // 构造失败不影响动画
  }
}
