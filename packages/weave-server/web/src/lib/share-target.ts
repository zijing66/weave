/**
 * 系统分享目标（Web Share Target）的页面侧桥：
 * - Service Worker 把 POST /share-target 的文件落进 Cache，跳到这里读出来；
 * - 选好会话后把分享记到待取队列（跨窗口经 BroadcastChannel），由该会话的
 *   对话面板取走并走既有上传管线，取走后才删 Cache。
 */

export const SHARE_CACHE = 'weave-share-target';
const SHARE_PREFIX = '/__share-target/';
const SHARE_FILES_EVENT = 'weave:share-files';
const SHARE_CHANNEL = 'weave-share-files';

export interface ShareTargetPayload {
  id: string;
  title: string;
  text: string;
  url: string;
  files: File[];
  missing: number;
}

interface ShareTargetMeta {
  id: string;
  createdAt?: number;
  title?: string;
  text?: string;
  url?: string;
  files?: Array<{ name: string; type: string; size: number; lastModified?: number; key: string }>;
}

function shareUrl(id: string, part: string): string {
  return new URL(`${SHARE_PREFIX}${id}/${part}`, window.location.origin).href;
}

export function shareTargetIdFromLocation(): string | null {
  if (typeof window === 'undefined' || window.location.pathname !== '/share-target') return null;
  return new URLSearchParams(window.location.search).get('id');
}

export function shareTargetErrorFromLocation(): string | null {
  if (typeof window === 'undefined' || window.location.pathname !== '/share-target') return null;
  return new URLSearchParams(window.location.search).get('error');
}

export async function readShareTarget(id: string): Promise<ShareTargetPayload | null> {
  if (typeof caches === 'undefined' || !id) return null;
  const cache = await caches.open(SHARE_CACHE);
  const metaRes = await cache.match(shareUrl(id, 'meta'));
  if (!metaRes) return null;
  let meta: ShareTargetMeta;
  try {
    meta = (await metaRes.json()) as ShareTargetMeta;
  } catch {
    return null;
  }
  const files: File[] = [];
  let missing = 0;
  const fallbackTime = meta.createdAt ?? Date.now();
  for (const f of meta.files ?? []) {
    const res = await cache.match(f.key);
    if (!res) {
      missing++;
      continue;
    }
    const blob = await res.blob();
    files.push(
      new File([blob], f.name, {
        type: f.type || blob.type,
        lastModified: f.lastModified ?? fallbackTime,
      }),
    );
  }
  const textParts = [meta.text, meta.url].filter(Boolean);
  let content = '';
  if (textParts.length > 0) content = [meta.title, ...textParts].filter(Boolean).join('\n');
  else if (files.length === 0 && meta.title) content = meta.title;
  if (content) {
    files.push(new File([content], 'shared-text.txt', { type: 'text/plain', lastModified: fallbackTime }));
  }
  return {
    id,
    title: meta.title ?? '',
    text: meta.text ?? '',
    url: meta.url ?? '',
    files,
    missing,
  };
}

export async function deleteShareTarget(id: string): Promise<void> {
  if (typeof caches === 'undefined' || !id) return;
  try {
    const cache = await caches.open(SHARE_CACHE);
    const prefix = `${SHARE_PREFIX}${id}/`;
    for (const key of await cache.keys()) {
      if (new URL(key.url).pathname.startsWith(prefix)) await cache.delete(key);
    }
  } catch {
    /* 清理失败不阻断主流程，SW 会按 TTL 回收 */
  }
}

interface PendingShare {
  shareId: string;
  files?: File[];
}

/** sessionId → 等待挂进输入框的分享（同一会话多次分享会累加）。 */
const pendingShares = new Map<string, PendingShare[]>();
let channel: BroadcastChannel | null = null;

function notify(sessionId: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(SHARE_FILES_EVENT, { detail: { sessionId } }));
}

function removePendingShare(shareId: string): void {
  for (const [sessionId, entries] of pendingShares) {
    const next = entries.filter((e) => e.shareId !== shareId);
    if (next.length === 0) pendingShares.delete(sessionId);
    else pendingShares.set(sessionId, next);
  }
}

function channelOf(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null;
  if (channel) return channel;
  channel = new BroadcastChannel(SHARE_CHANNEL);
  channel.onmessage = (event: MessageEvent) => {
    const msg = event.data as { type?: string; sessionId?: string; shareId?: string } | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'share' && msg.sessionId && msg.shareId) {
      const prev = pendingShares.get(msg.sessionId) ?? [];
      if (!prev.some((e) => e.shareId === msg.shareId)) {
        pendingShares.set(msg.sessionId, [...prev, { shareId: msg.shareId }]);
      }
      notify(msg.sessionId);
      return;
    }
    if (msg.type === 'consumed' && msg.shareId) removePendingShare(msg.shareId);
  };
  return channel;
}

export function queueSharedFiles(sessionId: string, files: readonly File[], shareId = ''): void {
  if (files.length === 0) return;
  const prev = pendingShares.get(sessionId) ?? [];
  pendingShares.set(sessionId, [...prev, { shareId, files: [...files] }]);
  notify(sessionId);
  if (shareId) channelOf()?.postMessage({ type: 'share', sessionId, shareId });
}

/** 取走后消费方未能交付（React StrictMode 双跑 effect / 组件提前卸载）时放回队列。 */
export function requeueSharedFiles(sessionId: string, files: readonly File[]): void {
  queueSharedFiles(sessionId, files);
}

export async function takeSharedFiles(sessionId: string): Promise<File[]> {
  const entries = pendingShares.get(sessionId);
  if (!entries || entries.length === 0) return [];
  pendingShares.delete(sessionId);
  const files: File[] = [];
  for (const entry of entries) {
    let list = entry.files;
    if (!list && entry.shareId) {
      const payload = await readShareTarget(entry.shareId).catch(() => null);
      list = payload?.files ?? [];
    }
    if (!list || list.length === 0) continue;
    files.push(...list);
    if (entry.shareId) {
      void deleteShareTarget(entry.shareId);
      channelOf()?.postMessage({ type: 'consumed', shareId: entry.shareId });
    }
  }
  return files;
}

export function subscribeSharedFiles(sessionId: string, onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  channelOf();
  const handler = (e: Event): void => {
    const detail = (e as CustomEvent<{ sessionId?: string }>).detail;
    if (detail?.sessionId === sessionId) onChange();
  };
  window.addEventListener(SHARE_FILES_EVENT, handler);
  return () => window.removeEventListener(SHARE_FILES_EVENT, handler);
}

const openIntents = new Set<string>();

export function markShareOpenIntent(sessionId: string): void {
  openIntents.add(sessionId);
}

export function consumeShareOpenIntent(sessionId: string): boolean {
  if (!openIntents.has(sessionId)) return false;
  openIntents.delete(sessionId);
  return true;
}
