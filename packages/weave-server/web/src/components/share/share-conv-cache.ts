import type { HookEventRow } from '@/lib/api';

// ---- 访客对话缓存（IndexedDB 分块，机制对齐主对话 conv-model 的缓存）----
// 重开访客页先拿缓存即时出画，服务端那一拍按 eventId 对账续接——省掉每次
// 进页都白等首轮拉取。**不自动清**：用户右上角点「清理消息历史」才整块删。
// 访客形状简单（只有事件行），单独一份小实现，不引主对话的 ConvEntry 模型。

const SHARE_CONV_CHUNK_MAX = 120;
const SHARE_CONV_DB = 'weave-share-conv-cache';
const SHARE_CONV_STORE = 'chunks';

interface ShareConvChunk {
  events: HookEventRow[];
}

let shareDbPromise: Promise<IDBDatabase | null> | null = null;
function shareConvDb(): Promise<IDBDatabase | null> {
  shareDbPromise ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(SHARE_CONV_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(SHARE_CONV_STORE)) req.result.createObjectStore(SHARE_CONV_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return shareDbPromise;
}

export function readShareConvCache(): Promise<HookEventRow[] | null> {
  return shareConvDb().then((db) => {
    if (!db) return null;
    return new Promise<HookEventRow[] | null>((resolve) => {
      try {
        const tx = db.transaction(SHARE_CONV_STORE, 'readonly');
        const req = tx.objectStore(SHARE_CONV_STORE).getAll() as IDBRequest<ShareConvChunk[]>;
        req.onsuccess = () => {
          const out: HookEventRow[] = [];
          const seen = new Set<number>();
          for (const chunk of req.result ?? []) {
            for (const e of chunk.events ?? []) {
              if (seen.has(e.id)) continue;
              seen.add(e.id);
              out.push(e);
            }
          }
          resolve(out.length > 0 ? out : null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  });
}

export function writeShareConvCache(shareId: string, events: readonly HookEventRow[]): void {
  void shareConvDb().then((db) => {
    if (!db || events.length === 0) return;
    try {
      const tx = db.transaction(SHARE_CONV_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_CONV_STORE);
      // 切块：以事件 id 为段界（块键 = 段尾 id）；不自动清——手动清理才删
      let cur: HookEventRow[] = [];
      let curTail = 0;
      const flush = (): void => {
        if (cur.length === 0) return;
        store.put({ events: cur }, `${shareId}|${curTail}`);
        cur = [];
      };
      for (const e of events) {
        cur.push(e);
        if (e.id > 0) {
          curTail = e.id;
          if (cur.length >= SHARE_CONV_CHUNK_MAX) flush();
        }
      }
      flush();
      tx.commit();
    } catch {
      // 缓存是加速，不是功能
    }
  });
}

/** 手动清理（访客页右上角）：该分享的全部缓存块整删。 */
export function clearShareConvCache(shareId: string): void {
  void shareConvDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(SHARE_CONV_STORE, 'readwrite');
      const store = tx.objectStore(SHARE_CONV_STORE);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const k of keys.result ?? []) {
          if (String(k).startsWith(`${shareId}|`)) store.delete(k);
        }
      };
      tx.commit();
    } catch {
      // 缓存是加速，不是功能
    }
  });
}
