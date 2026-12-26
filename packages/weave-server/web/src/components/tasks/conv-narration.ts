import type { ConvEntry, NarrationSeg } from './conv-types';

/** 按时刻归位：合并/缓存回来的条目可能把无 eventId 的 live/旁白插到错位，
 *  派生渲染前统一按 at 归位（已有序时只做一趟校验并原样复制）。 */
export function chronologicalEntries(entries: readonly ConvEntry[]): ConvEntry[] {
  let ordered = true;
  let prev = entries.length > 0 ? Date.parse(entries[0]!.at) : Number.NaN;
  for (let i = 1; i < entries.length; i += 1) {
    const at = Date.parse(entries[i]!.at);
    if (Number.isFinite(prev) && Number.isFinite(at) && at < prev) {
      ordered = false;
      break;
    }
    prev = at;
  }
  if (ordered) return [...entries];
  return [...entries].sort((a, b) => {
    const ta = Date.parse(a.at);
    const tb = Date.parse(b.at);
    if (!Number.isFinite(ta)) return Number.isFinite(tb) ? 1 : 0;
    if (!Number.isFinite(tb)) return -1;
    return ta - tb;
  });
}

/** 旁白段稳定键：uuid 优先；无 uuid（codex）按「时刻 + 归一文案」兜底——
 *  到达序数（n0/n1…）跨来路不稳定（SSE 先到拿 0、全量拉重拼拿 2），同一
 *  段两路各拿一个键就把去重打穿。时刻缺失 = null（插哪儿都是猜，不收）。 */
export function narrationKeyOf(seg: { at: string | null; text: string; uuid?: string }): string | null {
  if (!seg.at) return null;
  return seg.uuid ?? `n${seg.at}:${seg.text.replace(/\s+/g, ' ').trim()}`;
}

/**
 * 旁白段并进条目列（主对话的 entries 直接收纳旁白，不再走独立 state）：按时刻
 * 插入，**同刻的 user/compaction 算更晚**——转录 timestamp 与事件 createdAt
 * 同秒时伪严格，旁白插到同刻用户条目之后会把 user 夹进前后两段旁白中间；
 * 键相同（uuid / 兜底键）= 同一段，后到覆盖（全量拉的字段更全，保留旧条目上
 * 的 cachedAt 等本地记账）。
 */
function sameNarrationEntry(cur: ConvEntry, seg: NarrationSeg): boolean {
  return (
    cur.text === seg.text &&
    cur.at === seg.at &&
    cur.turnIndex === seg.turnIndex &&
    cur.promptIndex === seg.promptIndex &&
    JSON.stringify(cur.tokens ?? null) === JSON.stringify(seg.tokens ?? null)
  );
}

/** 已按时刻排序的 entries 与新增 assistant 条目做线性归并（同刻 assistant 排在非
 *  assistant 之前，保持新增条目输入顺序）；取代逐条 findIndex + splice 的 O(N²)。 */
export function mergeTimedEntries(
  existing: readonly ConvEntry[],
  additions: readonly ConvEntry[],
): ConvEntry[] {
  if (additions.length === 0) return [...existing];
  const sorted = additions
    .map((entry, order) => ({ entry, order }))
    .sort((a, b) => (a.entry.at < b.entry.at ? -1 : a.entry.at > b.entry.at ? 1 : a.order - b.order))
    .map((item) => item.entry);
  const anchors: number[] = [];
  for (const entry of sorted) {
    let lo = 0;
    let hi = existing.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (existing[mid]!.at < entry.at) lo = mid + 1;
      else hi = mid;
    }
    while (lo < existing.length && existing[lo]!.at === entry.at && existing[lo]!.role === 'assistant') {
      lo += 1;
    }
    anchors.push(lo);
  }
  const out: ConvEntry[] = [];
  let cursor = 0;
  for (let i = 0; i <= existing.length; i += 1) {
    while (cursor < sorted.length && anchors[cursor] === i) {
      out.push(sorted[cursor]!);
      cursor += 1;
    }
    if (i < existing.length) out.push(existing[i]!);
  }
  return out;
}

export function insertNarrationSegs(
  entries: readonly ConvEntry[],
  segs: readonly NarrationSeg[],
  reuse?: ReadonlyMap<string, ConvEntry>,
): ConvEntry[] {
  if (segs.length === 0) return [...entries];
  const out = [...entries];
  const indexByKey = new Map<string, number>();
  out.forEach((entry, index) => {
    if (!indexByKey.has(entry.key)) indexByKey.set(entry.key, index);
  });
  const additions: ConvEntry[] = [];
  const addIndexByKey = new Map<string, number>();
  for (const seg of segs) {
    const key = narrationKeyOf(seg);
    if (!key || !seg.text.trim()) continue;
    const at0 = seg.at!;
    const entry: ConvEntry = {
      key,
      role: 'assistant',
      at: at0,
      text: seg.text,
      narration: true,
      ...(seg.turnIndex !== undefined ? { turnIndex: seg.turnIndex } : {}),
      ...(seg.promptIndex !== undefined ? { promptIndex: seg.promptIndex } : {}),
      ...(seg.tokens ? { tokens: seg.tokens } : {}),
    };
    const i = indexByKey.get(key);
    if (i !== undefined) {
      const cur = out[i]!;
      if (!sameNarrationEntry(cur, seg)) out[i] = { ...cur, ...entry };
      continue;
    }
    const a = addIndexByKey.get(key);
    if (a !== undefined) {
      const cur = additions[a]!;
      if (!sameNarrationEntry(cur, seg)) additions[a] = { ...cur, ...entry };
      continue;
    }
    const prev = reuse?.get(key);
    const next = prev ? (sameNarrationEntry(prev, seg) ? prev : { ...prev, ...entry }) : entry;
    addIndexByKey.set(key, additions.length);
    additions.push(next);
  }
  return mergeTimedEntries(out, additions);
}

/**
 * 全量对账：旁白账以最新全量集为准——append 永不删的话，转录被压缩重写/换
 * 文件后旧段成孤儿（daemon 全量解析是整份重来的，前端也整份对齐）。摘掉全部
 * 旧旁白条目再并新段，事件条目原样保留。
 */
export function reconcileNarrationSegs(
  entries: readonly ConvEntry[],
  segs: readonly NarrationSeg[],
): ConvEntry[] {
  const old = new Map<string, ConvEntry>();
  const base: ConvEntry[] = [];
  for (const e of entries) {
    if (e.live === true || (e.narration !== true && e.narrated !== true)) base.push(e);
    else if (e.narration === true) old.set(e.key, e);
  }
  return insertNarrationSegs(base, segs, old);
}

/**
 * 最新一页续接（loadNewest 的对账合并）：事件条目按 eventId 裁——
 * `>= pageOldest` 的由 page 取代（页内是权威版），空档靠拉历史补；
 * **补采条目（旁白/命令回显，无 eventId）不比事件键**——`(eventId ?? 0)` 恒 0
 * 会把它们全体当成「最旧」搬到队首（2026-12-03 用户实测：新消息一落账，
 * 页中间的系统气泡集体消失）。按时刻归位：早于页首的留队首，页内的插回 page。
 */
export function mergeNewestPage(
  prev: readonly ConvEntry[],
  page: readonly ConvEntry[],
): ConvEntry[] {
  const pageOldest = page[0]?.eventId;
  if (prev.length === 0 || pageOldest === undefined) return [...page];
  const pageHeadAt = page[0]?.at;
  const kept: ConvEntry[] = [];
  const inbound: ConvEntry[] = [];
  for (const e of prev) {
    if (e.eventId !== undefined) {
      if (e.eventId < pageOldest) kept.push(e);
    } else if (pageHeadAt !== undefined && e.at >= pageHeadAt) {
      inbound.push(e);
    } else {
      kept.push(e);
    }
  }
  const merged: ConvEntry[] = [...kept, ...page];
  if (inbound.length > 0) {
    const inPage = new Set(page.map((e) => e.key));
    for (const e of inbound) {
      if (inPage.has(e.key)) continue; // page 已带权威版，不重插
      const idx = merged.findIndex((x) => x.at > e.at || (x.at === e.at && x.role !== 'assistant'));
      if (idx < 0) merged.push(e);
      else merged.splice(idx, 0, e);
    }
  }
  return merged;
}

/**
 * 补齐页（缓存偏移量 → 水位线）并入现有条目：区间内以补齐页为准，区间之前
 * （缓存旧条目）与区间之后（揭幕后已拉到的更新条目）原样保留；无事件 id 的
 * 条目（live / 旁白 / 投递行）按时间插回。
 */
export function mergeCatchupPage(
  prev: readonly ConvEntry[],
  page: readonly ConvEntry[],
): ConvEntry[] {
  if (page.length === 0) return [...prev];
  if (prev.length === 0) return [...page];
  const pageOldest = page[0]?.eventId;
  let pageNewest: number | undefined;
  for (const e of page) {
    if (e.eventId !== undefined && (pageNewest === undefined || e.eventId > pageNewest)) {
      pageNewest = e.eventId;
    }
  }
  const inPage = new Set(page.map((e) => e.key));
  if (pageOldest === undefined || pageNewest === undefined) return mergeNewestPage(prev, page);
  const older: ConvEntry[] = [];
  const newer: ConvEntry[] = [];
  const floating: ConvEntry[] = [];
  for (const e of prev) {
    if (inPage.has(e.key)) continue;
    if (e.eventId !== undefined) {
      if (pageOldest !== undefined && e.eventId < pageOldest) older.push(e);
      else if (pageNewest !== undefined && e.eventId > pageNewest) newer.push(e);
    } else {
      floating.push(e);
    }
  }
  const merged: ConvEntry[] = [...older, ...page, ...newer];
  for (const e of floating) {
    const idx = merged.findIndex((x) => x.at > e.at || (x.at === e.at && x.role !== 'assistant'));
    if (idx < 0) merged.push(e);
    else merged.splice(idx, 0, e);
  }
  return merged;
}

/**
 * 旁白插进对话流（ShareView 只读面用）：= 并段 + 升格派生一次做完。主对话
 * （use-conv-thread）不走它——entries 直接收纳旁白段，升格在那边按 memo 派生。
 */
export function withNarration(
  entries: readonly ConvEntry[],
  narration: ReadonlyArray<NarrationSeg> | null,
): ConvEntry[] {
  if (!narration?.length) return [...entries];
  return promoteNarration(insertNarrationSegs(entries, narration));
}

/**
 * 升格派生（纯函数，不写回数据层）：旁白段在渲染前按轮归属升出「回答气泡」。
 * 两路：
 * - 显式轮次：同 (promptIndex, turnIndex) 的**相邻**旁白段（任何非旁白条目断 run
 *   ——与 stackUnitsOf 的相邻性分组同判据），末段升格为回答气泡。全表分组会把
 *   被用户气泡隔开的两段错连成同轮，升格落错位。
 * - 降级路径（缺轮次的段）：无 Stop 收尾的轮（被打断 / 连续追问顶掉）——转录里
 *   这串旁白的最后一段是事实上的收尾回复，后面紧跟下一条用户提问、中间没有闭轮
 *   事件。升格为普通气泡；有 Stop 的轮被闭轮气泡挡住不升。
 */
/** 升格结果按源条目引用缓存：条目数组每次派生重建，不缓存的话同一段旁白
 *  每拍都换新对象，气泡 memo 全失效（长会话每条事件全量重渲染）。 */
const promotedCache = new WeakMap<ConvEntry, ConvEntry>();
function promotedNarrationOf(last: ConvEntry): ConvEntry {
  const hit = promotedCache.get(last);
  if (hit) return hit;
  const { narration: _drop, turnIndex: _t, promptIndex: _p, ...promoted } = last;
  promoted.narrated = true;
  promoted.tokens = last.tokens;
  promotedCache.set(last, promoted);
  return promoted;
}
const promotedLooseCache = new WeakMap<ConvEntry, ConvEntry>();
function promotedLooseNarrationOf(last: ConvEntry): ConvEntry {
  const hit = promotedLooseCache.get(last);
  if (hit) return hit;
  const { narration: _drop, ...promoted } = last;
  promotedLooseCache.set(last, promoted);
  return promoted;
}

export function promoteNarration(entries: readonly ConvEntry[]): ConvEntry[] {
  const out = [...entries];
  // 显式轮次
  let i = 0;
  while (i < out.length) {
    const e = out[i]!;
    if (e.role !== 'assistant' || e.narration !== true || e.turnIndex === undefined) {
      i += 1;
      continue;
    }
    let j = i;
    while (
      j + 1 < out.length &&
      out[j + 1]!.role === 'assistant' &&
      out[j + 1]!.narration === true &&
      out[j + 1]!.turnIndex === e.turnIndex &&
      out[j + 1]!.promptIndex === e.promptIndex
    )
      j += 1;
    const last = out[j]!;
    out[j] = promotedNarrationOf(last);
    i = j + 1;
  }
  // 降级路径（live 事件条目不是转录旁白，不参与升格）
  for (let i = 0; i < out.length; i += 1) {
    if (
      out[i]!.role !== 'assistant' ||
      out[i]!.narration !== true ||
      out[i]!.live === true ||
      out[i]!.turnIndex !== undefined
    )
      continue;
    let j = i;
    while (
      j + 1 < out.length &&
      out[j + 1]!.role === 'assistant' &&
      out[j + 1]!.narration === true &&
      out[j + 1]!.live !== true &&
      out[j + 1]!.turnIndex === undefined
    )
      j += 1;
    const next = out[j + 1];
    if (next && (next.role === 'user' || next.role === 'compaction')) {
      out[j] = promotedLooseNarrationOf(out[j]!);
    }
    i = j;
  }
  return dedupeNarrationClose(out);
}

/** 与收尾气泡同文案的旁白/升格段**按条对账**（派生层持续判据）：insert 侧的同文
 *  案跳过（insertNarrationSegs 的 closeTexts）只在旁白段插入那一刻对比——旁白帧
 *  先到、Stop 事件后落时检查放行，重复气泡一直挂到刷新（2026-12-07 用户实测）。
 *  这里每次派生都对账：每枚收尾气泡只认领它**前面最近的一枚**同文案旁白（那才是
 *  同一条消息的转录行）；更早的同文案旁白是模型真说了两遍，如实保留；旁白时刻
 *  晚于收尾的不认领（那是下一轮的同文案消息，等它自己的 Stop）。幸存者恒为事件
 *  气泡（有 eventId，翻页游标锚）；升格段带的 tokens 并过去（usage 读数不丢）。 */
function dedupeNarrationClose(entries: ConvEntry[]): ConvEntry[] {
  const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const byText = new Map<string, number[]>();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.role !== 'assistant' || e.live === true) continue;
    if (e.narration !== true && e.narrated !== true) continue;
    const key = normalize(e.text);
    const list = byText.get(key);
    if (list) list.push(i);
    else byText.set(key, [i]);
  }
  const claimed = new Set<number>();
  const tokenUpdates = new Map<number, ConvEntry>();
  const pointers = new Map<string, number>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const close = tokenUpdates.get(i) ?? entries[i]!;
    if (
      close.role !== 'assistant' ||
      close.narration === true ||
      close.narrated === true ||
      close.preQuestion === true
    ) {
      continue;
    }
    const key = normalize(close.text);
    const list = byText.get(key);
    if (!list || list.length === 0) continue;
    let p = pointers.has(key) ? pointers.get(key)! : list.length - 1;
    while (p >= 0 && (list[p]! >= i || claimed.has(list[p]!))) p -= 1;
    pointers.set(key, p);
    if (p < 0) continue;
    const j = list[p]!;
    claimed.add(j);
    pointers.set(key, p - 1);
    const e = entries[j]!;
    if (e.tokens && close.tokens === undefined) {
      tokenUpdates.set(i, { ...close, tokens: e.tokens });
    }
  }
  if (claimed.size === 0) return entries;
  const out: ConvEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (claimed.has(i)) continue;
    out.push(tokenUpdates.get(i) ?? entries[i]!);
  }
  return out;
}

/**
 * 回退标记：宿主 rewind（Esc Esc / `/rewind`）把对话退回历史某处后，被退掉的
 * 那段气泡置灰保留展示。区间语义 = `[boundaryAt, at)`：boundaryAt 是**第一条
 * 被退掉的 prompt**（含），at 是回退后第一条新 prompt（不含）——两者都由 harness
 * 从转录的轮次计数给出（claude 的 `turnPosition.promptIndex` 严格下降）。
 * 多次回退各管各的段，取并集。
 */
const rewindCache = new WeakMap<ConvEntry, { sig: string; out: ConvEntry }>();

export function withRewinds(
  entries: readonly ConvEntry[],
  rewinds: ReadonlyArray<{ at: string; boundaryAt: string | null }> | null,
): ConvEntry[] {
  if (!rewinds?.length) return [...entries];
  const ranges = rewinds
    .map((r) => ({ from: r.boundaryAt === null ? -Infinity : Date.parse(r.boundaryAt), to: Date.parse(r.at) }))
    .filter((r) => Number.isFinite(r.to) && (r.from === -Infinity || Number.isFinite(r.from)));
  if (ranges.length === 0) return [...entries];
  const sig = rewinds.map((r) => `${r.at}|${r.boundaryAt ?? ''}`).join('');
  return entries.map((e) => {
    const at = Date.parse(e.at);
    if (!Number.isFinite(at)) return e;
    if (ranges.some((r) => at >= r.from && at < r.to)) {
      const hit = rewindCache.get(e);
      if (hit && hit.sig === sig) return hit.out;
      const out = { ...e, rewound: true };
      rewindCache.set(e, { sig, out });
      return out;
    }
    return e;
  });
}
