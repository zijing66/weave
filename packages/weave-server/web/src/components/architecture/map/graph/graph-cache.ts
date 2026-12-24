const DB_NAME = 'weave:architecture-graph-cache';
const STORE = 'entries';
const DB_VERSION = 1;
const TTL_MS = 60_000;
const MAX_ENTRIES = 24;
const MAX_TOTAL_BYTES = 24_000_000;
const MAX_ENTRY_BYTES = 3_000_000;

interface CacheEntry {
  key: string;
  savedAt: number;
  lastAccess: number;
  bytes: number;
  payload: unknown;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

export async function readGraphCache<T>(key: string): Promise<T | null> {
  const db = await openCacheDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE, 'readonly');
    const entry = (await requestResult(tx.objectStore(STORE).get(key))) as CacheEntry | undefined;
    if (!entry || Date.now() - entry.savedAt > TTL_MS) return null;
    return entry.payload as T;
  } catch {
    return null;
  }
}

export async function writeGraphCache(key: string, payload: unknown): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  let bytes: number;
  try {
    bytes = JSON.stringify(payload).length;
  } catch {
    return;
  }
  if (bytes > MAX_ENTRY_BYTES) return;
  const now = Date.now();
  try {
    const entry: CacheEntry = { key, savedAt: now, lastAccess: now, bytes, payload };
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
      tx.objectStore(STORE).put(entry);
    });
    const pruneTx = db.transaction(STORE, 'readwrite');
    const store = pruneTx.objectStore(STORE);
    const getAll = store.getAll();
    getAll.onsuccess = () => {
      const entries = getAll.result as CacheEntry[];
      const live = entries
        .filter((e) => now - e.savedAt <= TTL_MS)
        .sort((a, b) => b.lastAccess - a.lastAccess);
      let total = 0;
      let kept = 0;
      for (const e of live) {
        if (kept >= MAX_ENTRIES || total + e.bytes > MAX_TOTAL_BYTES) {
          store.delete(e.key);
          continue;
        }
        total += e.bytes;
        kept += 1;
      }
    };
    pruneTx.onerror = () => undefined;
  } catch {
    /* cache is best-effort */
  }
}

export async function clearGraphCache(): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
  } catch {
    /* cache is best-effort */
  }
}
