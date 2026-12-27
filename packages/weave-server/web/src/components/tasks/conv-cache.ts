import type { ConvEntry } from './conv-types';
import { chronologicalEntries } from './conv-narration';

/**
 * 对话缓存（IndexedDB，分块）：重开弹窗先拿缓存即时出画，再被服务端那一页对账
 * 续接/替换——省掉每次开弹窗都等服务端那一趟。**时间线游标是条目自带的统一
 * offset**（分块键沿用 eventId 段），缓存只是同一批条目的提前副本，不引入第二
 * 事实源：过期条目按 key/offset 被服务端页覆盖，投递行（pipe）恒现拉。
 *
 * 存储 24h 窗（用户裁决 2026-11-28）：条目带 `cachedAt`（到达本地时刻——翻页
 * 加载的历史也记到达，旧会话的历史一到就续窗，不会一刷新就丢翻过的数据）；
 * 超窗的块自动清掉，更早历史只能向上翻重新加载。分块按 eventId 段切（块键 =
 * 段尾 eventId）：写走单块增量（不再整包 stringify 上百条长正文），读按块拼回，
 * 清理整块删——IDB 异步读写不占主线程，配额也远大于 sessionStorage（原来写满
 * 即静默丢，翻阅历史攒多了就没了）。
 */
const CONV_CACHE_TTL_MS = 24 * 60 * 60_000;
/** 每块多少条（对齐 CONV_PAGE 的一页多一点，写放大最小）。 */
const CONV_CHUNK_MAX = 120;

const CONV_DB = 'weave-conv-cache';
const CONV_STORE = 'chunks';

const chunkKey = (sessionId: string, tailEventId: number): string => `${sessionId}|${tailEventId}`;

/** 缓存只留工具调用与子 agent 回复类 live 条目：旧版写进缓存的非工具 live 事件
 *  （通知/错误等）不再进对话，读到/写回时一并剔除。 */
const keepLiveEntry = (e: ConvEntry): boolean =>
  e.live !== true || e.toolCall === true || e.agentReply === true;
/** 缓存/恢复只留最近这么多条 live 过程气泡：长会话历史工具事件成千上万，全量
 *  回灌会把首屏 DOM 顶到几万节点；更早的随向上翻页按需补回。 */
const LIVE_CACHE_MAX = 400;
function capLiveEntries(entries: readonly ConvEntry[]): ConvEntry[] {
  let liveCount = 0;
  for (const e of entries) if (e.live === true) liveCount += 1;
  if (liveCount <= LIVE_CACHE_MAX) return [...entries];
  let drop = liveCount - LIVE_CACHE_MAX;
  const out: ConvEntry[] = [];
  for (const e of entries) {
    if (e.live === true && drop > 0) {
      drop -= 1;
      continue;
    }
    out.push(e);
  }
  return out;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
/** 缓存是加速不是功能：open 被阻塞（onblocked）或长时间不回调时必须落定 null，
 *  否则所有缓存读写连同首屏揭幕闸一起永久挂起。 */
const CONV_DB_OPEN_TIMEOUT_MS = 3000;
function convDb(): Promise<IDBDatabase | null> {
  dbPromise ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    let done = false;
    const finish = (db: IDBDatabase | null): void => {
      if (done) {
        db?.close();
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve(db);
    };
    const timer = setTimeout(() => finish(null), CONV_DB_OPEN_TIMEOUT_MS);
    try {
      // v2：对话时间线改由服务端统一 offset 分页；升级时清掉 v1 无 offset 的旧缓存。
      const req = indexedDB.open(CONV_DB, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CONV_STORE)) {
          db.createObjectStore(CONV_STORE);
        } else {
          req.transaction?.objectStore(CONV_STORE).clear();
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
  return dbPromise;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** 缓存里的一条块：entries（含 cachedAt）+ 首次到达时刻（清理判据）。
 *  旁白条目（`narration: true` 类型标记）与事件条目同列表同窗，不另设字段。 */
interface ConvChunk {
  entries: ConvEntry[];
  firstCachedAt: number;
}

/** 到达时刻记账（导出）：翻页加载的历史在并入 entries 前盖戳——旧会话的历史
 *  一到就续 24h 窗，不会一刷新就丢翻过的数据。已盖戳且无 pipe 的条目原引用
 *  返回（写盘每拍都过这里，全量克隆是纯浪费；引用同一性也利于下游 memo）。 */
export function stampArrived(entries: readonly ConvEntry[]): ConvEntry[] {
  if (!entries.some((e) => e.cachedAt === undefined || 'pipe' in e)) return entries as ConvEntry[];
  const now = Date.now();
  return entries.map((e) => {
    if (e.cachedAt !== undefined && !('pipe' in e)) return e;
    const { pipe: _pipe, ...rest } = e;
    return { ...rest, cachedAt: e.cachedAt ?? now };
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T> | IDBRequest<T>,
): Promise<T | null> {
  const db = await convDb();
  if (!db) return null;
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(CONV_STORE, mode);
      const store = tx.objectStore(CONV_STORE);
      let out: T | null = null;
      let innerError: unknown = null;
      // run 的整条 await 链（含链中再发的请求）都跑在事务存活期内——IDB 事务
      // 在微任务链走完且无 pending 请求才提交，回调链里续发请求是合法用法。
      Promise.resolve()
        .then((): T | Promise<T> | IDBRequest<T> => run(store))
        .then((v) => {
          out = ((v as T) ?? null) as T | null;
        })
        .catch((e) => {
          innerError = e;
        });
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(innerError ?? tx.error ?? new Error('idb aborted'));
    });
  } catch {
    return null; // 缓存是加速，不是功能
  }
}

/** 预取（会话行按下时调）：只热连接与块账，结果丢弃——use-conv-thread 打开时会
 *  正经读一遍。IDB open 首次最贵（~几十 ms），预取把它挪到点击装配之前。 */
export function prefetchConvCache(sessionId: string): void {
  void readConvCache(sessionId).catch(() => undefined);
}

/** 读：24h 内到达的块按 eventId 升序拼回（超窗块当作没有——下次写盘顺手清）。
 *  旁白条目（narration: true）与事件条目同列表拼回，调用方按类型标记拆账。
 *  键范围查询只拉本会话的块——全库 getAll 会把其他会话的块也反序列化一遍，
 *  会话越多开面板的读放大越重。 */
export async function readConvCache(sessionId: string): Promise<ConvEntry[] | null> {
  const cutoff = Date.now() - CONV_CACHE_TTL_MS;
  const range = sessionKeyRange(sessionId);
  const chunks = await withStore<Array<{ key: string; chunk: ConvChunk }>>('readonly', async (store) => {
    const [all, keys] = await Promise.all([
      idbReq(store.getAll(range) as IDBRequest<ConvChunk[]>),
      idbReq(store.getAllKeys(range) as IDBRequest<IDBValidKey[]>),
    ]);
    return all
      .map((chunk, i) => ({ chunk, key: String(keys[i]) }))
      // range 命中时前缀过滤是幂等冗余；IDBKeyRange 缺席回退全量时它兜底
      .filter(({ key, chunk }) => key.startsWith(`${sessionId}|`) && chunk.firstCachedAt > cutoff)
      .sort((a, b) => tailEventIdOf(a.key) - tailEventIdOf(b.key));
  });
  if (!chunks || chunks.length === 0) return null;
  // 坏块/旧形状不能把读缓存变成 reject：调用方靠它落定首屏揭幕闸。
  try {
    // 播种签名账：读回时记下盘上现存块的签名——重载后的首写才能按签名对账、
    // 并删掉上一版页面留下的陈旧键（签名账是模块态，重载即空）。
    const sigs = new Map<string, string>();
    for (const c of chunks) sigs.set(c.key, chunkSigOf(c.chunk.entries));
    chunkSigs.set(sessionId, sigs);
    const seen = new Set<string>();
    const out: ConvEntry[] = [];
    for (const { chunk } of chunks) {
      for (const e of chunk.entries) {
        if (!keepLiveEntry(e)) continue;
        if (seen.has(e.key)) continue;
        seen.add(e.key);
        out.push(e);
      }
    }
    // 旁白/live 条目（无 eventId 的补采段）不按事件序、按时刻归位：块序拼回只保证
    // 事件段单调，补采条目夹在中间，读回来按时刻归一才与写盘前的 entries 同序。
    return out.length > 0 ? capLiveEntries(chronologicalEntries(out)) : null;
  } catch {
    return null;
  }
}

function tailEventIdOf(key: string): number {
  const n = Number(key.split('|')[1]);
  return Number.isFinite(n) ? n : 0;
}

/** 本会话的块键范围（`sid|` 前缀闭区间）：读/写/清都只碰本会话的块。
 *  `IDBKeyRange` 缺席（非浏览器环境/测试 stub）回退 null = getAll 全量。 */
function sessionKeyRange(sessionId: string): IDBKeyRange | null {
  if (typeof IDBKeyRange === 'undefined') return null;
  return IDBKeyRange.bound(`${sessionId}|`, `${sessionId}|￿`, false, false);
}

/**
 * 写：条目按「连续同批到达段」切块（每段 ≤ CONV_CHUNK_MAX，键 = 段尾有事件的
 * eventId；补采条目（无 eventId）跟着前面的事件段走），每拍立即落盘。
 * 脏块签名：上一版签名相同的块不重 put（写放大从全量降到尾部脏块）；
 * 本会话签名账里没有的键 = 陈旧块（尾部键被新块取代/对账摘除的段）删掉。
 * 超窗块清理归 pruneConvCache（写路径不做全库扫描）。旁白条目
 * （narration: true 类型标记）与其他补采条目同一条路，不另设字段。
 */
/** 每会话上一版写盘的块签名（块键 → 内容签名）。模块级：跨写拍比对增量；
 *  重载即空（readConvCache 读回时播种），测试用 resetConvCacheSigs 清。 */
const chunkSigs = new Map<string, Map<string, string>>();

/** 测试口：清空签名账（模块级 Map 跨用例残留会让签名比对读到上一用例的账）。 */
export function resetConvCacheSigs(): void {
  chunkSigs.clear();
}

/** 块内容签名：条数 + 首尾键 + 正文长度和。同键条目被原地合并成更全版本时
 *  长度几乎必变；极端同长漏判只让旧版本多活一轮，下个键变化自愈。 */
function chunkSigOf(entries: readonly ConvEntry[]): string {
  let chars = 0;
  for (const e of entries) chars += e.text.length + (e.commandOutput?.length ?? 0);
  return `${entries.length}|${entries[0]?.key ?? ''}|${entries[entries.length - 1]?.key ?? ''}|${chars}`;
}

export function writeConvCache(sessionId: string, entries: readonly ConvEntry[]): void {
  const stamped = stampArrived(capLiveEntries(entries));
  const cutoff = Date.now() - CONV_CACHE_TTL_MS;
  // 切块：以有 eventId 的条目为段界（它就是块键），无事件的补采条目并入当前段。
  const chunks: Array<{ key: string; chunk: ConvChunk }> = [];
  const seenKeys = new Set<string>();
  let cur: ConvEntry[] = [];
  let curTail = 0;
  let firstCachedAt = Number.POSITIVE_INFINITY;
  const flush = (): void => {
    if (cur.length === 0) return;
    const key = chunkKey(sessionId, curTail);
    if (seenKeys.has(key)) {
      // 段满断块后 curTail 未推进，后续纯补采段（无事件）会撞同一个键——
      // 并回同键块，绝不能整块覆盖（那会把刚写的整块顶掉）。
      chunks.find((c) => c.key === key)!.chunk.entries.push(...cur);
    } else {
      seenKeys.add(key);
      chunks.push({ key, chunk: { entries: cur, firstCachedAt } });
    }
    cur = [];
    firstCachedAt = Number.POSITIVE_INFINITY;
  };
  for (const e of stamped) {
    if (!keepLiveEntry(e)) continue;
    cur.push(e);
    firstCachedAt = Math.min(firstCachedAt, e.cachedAt ?? Date.now());
    if (e.eventId !== undefined) {
      curTail = e.eventId;
      if (cur.length >= CONV_CHUNK_MAX) flush();
    }
  }
  flush();
  const prevSigs = chunkSigs.get(sessionId);
  const nextSigs = new Map<string, string>();
  void withStore('readwrite', async (store) => {
    for (const c of chunks) {
      // 空的 firstCachedAt 兜底（理论不可达，防御 IDB 里残的旧形状）
      if (!Number.isFinite(c.chunk.firstCachedAt) || c.chunk.firstCachedAt < cutoff) {
        store.delete(c.key);
        continue;
      }
      const sig = chunkSigOf(c.chunk.entries);
      nextSigs.set(c.key, sig);
      if (prevSigs?.get(c.key) === sig) continue; // 未变的块不重写
      store.put(c.chunk, c.key);
    }
    // 上一版写过、这版没有的键 = 陈旧块（尾部键被新块取代/旁白被对账摘除）
    if (prevSigs) for (const k of prevSigs.keys()) if (!nextSigs.has(k)) store.delete(k);
    chunkSigs.set(sessionId, nextSigs);
  });
}

/**
 * 全量清理（会话全量落账时调）：**不活跃超 24h 的会话**（lastSeenAt 早于 cutoff）
 * 连对话内容整批删；活跃会话只删超到达窗的块。列表里没有的会话（已删）同批清。
 * 传 `null` = 拿不到会话账（理论不达，防御）时退回只按到达窗清。
 */
export async function pruneConvCache(aliveSessions: ReadonlyArray<{ sessionId: string; lastSeenAt: string }> | null): Promise<void> {
  const cutoff = Date.now() - CONV_CACHE_TTL_MS;
  await withStore('readwrite', async (store) => {
    const [all, keys] = await Promise.all([
      idbReq(store.getAll() as IDBRequest<ConvChunk[]>),
      idbReq(store.getAllKeys() as IDBRequest<IDBValidKey[]>),
    ]);
    const idle = new Set(
      (aliveSessions ?? [])
        .filter((s) => Date.parse(s.lastSeenAt) < cutoff)
        .map((s) => s.sessionId),
    );
    const alive = aliveSessions ? new Set(aliveSessions.map((s) => s.sessionId)) : null;
    for (let i = 0; i < all.length; i++) {
      const sid = String(keys[i]).split('|')[0] ?? '';
      const staleArrival = (all[i]!.firstCachedAt ?? 0) < cutoff;
      if (staleArrival || (alive !== null && (!alive.has(sid) || idle.has(sid)))) {
        store.delete(keys[i]!);
      }
    }
  });
}
