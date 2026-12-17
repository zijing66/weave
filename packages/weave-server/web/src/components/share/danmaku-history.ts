import type { ShareDanmakuRow } from '@/lib/api';

/** 弹幕历史与拉取游标落 IndexedDB（刷新不丢）：一行一分享（rows + 游标）。
 *  服务端账 24h 滚动，本地历史按同一 TTL 清理（读/写/开库各扫一遍）——
 *  列表不按条数截断，过期行与过期分享记录自动删，存储不会无限增长。 */
const DANMAKU_DB = 'weave-share-danmaku';
const DANMAKU_STORE = 'history';
export const DANMAKU_TTL_MS = 24 * 60 * 60_000;

export interface DanmakuHistoryRow {
  rows: ShareDanmakuRow[];
  /** 记账时的服务端游标纪元：daemon 重启即换——换纪元 = 本地历史作废重拉。 */
  epoch: string;
}

export function danmakuFresh(d: ShareDanmakuRow, cutoff: number): boolean {
  return (Date.parse(d.at) || 0) >= cutoff;
}

/** 开库顺手清过期分享记录（整条记录的行都超 TTL 即删）。 */
function pruneDanmakuHistory(db: IDBDatabase): void {
  try {
    const cutoff = Date.now() - DANMAKU_TTL_MS;
    const store = db.transaction(DANMAKU_STORE, 'readwrite').objectStore(DANMAKU_STORE);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) return;
      const rec = cur.value as DanmakuHistoryRow | undefined;
      const newest = (rec?.rows ?? []).reduce((m, d) => Math.max(m, Date.parse(d.at) || 0), 0);
      if (newest < cutoff) cur.delete();
      cur.continue();
    };
  } catch {
    // 清理失败不打扰主面
  }
}

let danmakuDbPromise: Promise<IDBDatabase | null> | null = null;
function danmakuDb(): Promise<IDBDatabase | null> {
  danmakuDbPromise ??= new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DANMAKU_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(DANMAKU_STORE)) req.result.createObjectStore(DANMAKU_STORE);
      };
      req.onsuccess = () => {
        resolve(req.result);
        pruneDanmakuHistory(req.result);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return danmakuDbPromise;
}

/** 读该分享的本地弹幕历史（异步；形状闸过滤旧形状行；纪元由调用方比对）。 */
export function readHistory(shareId: string): Promise<DanmakuHistoryRow | null> {
  return danmakuDb().then(
    (db) =>
      new Promise<DanmakuHistoryRow | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const req = db.transaction(DANMAKU_STORE, 'readonly').objectStore(DANMAKU_STORE).get(shareId) as IDBRequest<
            DanmakuHistoryRow | undefined
          >;
          req.onsuccess = () => {
            const parsed = req.result?.rows;
            if (!Array.isArray(parsed)) return resolve(null);
            const cutoff = Date.now() - DANMAKU_TTL_MS;
            const rows = parsed.filter(
              (d): d is ShareDanmakuRow =>
                d != null &&
                typeof d === 'object' &&
                Number.isFinite((d as ShareDanmakuRow).seq) &&
                typeof (d as ShareDanmakuRow).at === 'string' &&
                danmakuFresh(d as ShareDanmakuRow, cutoff),
            );
            resolve({ rows, epoch: req.result?.epoch ?? '' });
          };
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

export function writeHistory(shareId: string, rows: ShareDanmakuRow[], epoch: string): void {
  const cutoff = Date.now() - DANMAKU_TTL_MS;
  const kept = rows.filter((d) => danmakuFresh(d, cutoff));
  void danmakuDb().then((db) => {
    if (!db) return;
    try {
      const store = db.transaction(DANMAKU_STORE, 'readwrite').objectStore(DANMAKU_STORE);
      store.put({ rows: kept, epoch } satisfies DanmakuHistoryRow, shareId);
    } catch {
      // 存不进就只在内存里活
    }
  });
}
