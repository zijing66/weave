import type { SessionMessageRow } from '@/lib/api';
import { stripPromptDecor } from '@/lib/hook-payload';
import { IMAGE_MARKER } from './conv-attachments';
import type { ConvEntry } from './conv-types';

/** 投递行被事件认领的时间容差：同文案且时刻相近 = 同一条消息（正常通道秒级）。 */
const CLAIM_MS = 10 * 60_000;

/**
 * 文案归一（`claims` 的比对形态）：`stripPromptDecor` 剥运输装饰、宿主折叠标记与
 * ANSI（超长粘贴 / 终端粘贴残留），再折叠空白；两侧才是同一形态（与服务端回执
 * 比对同一条规则，见 `message-deliverer.ts` 的 normalizePromptText）。
 */
function normalizeText(text: string): string {
  return stripPromptDecor(text).text.replace(/\s+/g, ' ').trim();
}

/** 归一结果记账（WeakMap 按 entry 引用）：attachDeliveries 每拍对每条 user 正文
 *  跑两个正则全文扫描，entries 各拍间引用本就保持同一性——同一 entry 只算一次。 */
const normalizedTexts = new WeakMap<ConvEntry, string>();
function normalizedTextOf(entry: ConvEntry): string {
  let hit = normalizedTexts.get(entry);
  if (hit === undefined) {
    hit = normalizeText(entry.text);
    normalizedTexts.set(entry, hit);
  }
  return hit;
}

/** 投递行与事件条目是不是同一条消息（归一后全等）。`entryNormalized` 已由调用方
 *  归一（WeakMap 记账，同一 entry 只算一次）。带图的放宽一档：claude 的
 *  粘贴处理会把多行文本的 chunk 用空串连起来，且正文里的图会变成 `[Image #N]`
 *  占位——不剥占位就永远认领不到，同一条消息会显示两遍（一遍真气泡、一遍停在
 *  投递样式上）。占位胶囊原地展开的图片路径行（`rowPaths` 里那些）在会话那侧
 *  同样被换成占位记号，归一时一并剥掉。 */
function claims(entryNormalized: string, rowText: string, rowPaths: readonly string[] = []): boolean {
  const a = entryNormalized;
  const b = normalizeText(rowText);
  if (a === b) return true;
  // 宿主把多行 chunk 用空串拼接时折叠空白对不上，去尽空白再比一次（同服务端）。
  const aCompact = a.replace(/\s+/g, '');
  if (aCompact && aCompact === b.replace(/\s+/g, '')) return true;
  if (rowPaths.length === 0) return false;
  const drop = (s: string): string =>
    s
      .replace(IMAGE_MARKER, '')
      .replace(
        new RegExp(
          rowPaths
            .filter((p) => p)
            .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('|'),
          'g',
        ),
        '',
      )
      .replace(/\s+/g, '');
  return drop(a) === drop(b);
}

/**
 * 投递行归位：同文案、时刻相近的事件条目认领它（气泡上挂状态/回执点，不重复渲染）；
 * **认领不到的不进对话**——对话里的气泡只能是会话真说过的话（hook 事件），
 * 还没送出去 / 送失败 / 被暂扣的行混进来就是凭空多一条消息。它们归 `outbox`，
 * 在对话尾巴上**当最新那几条气泡**摆着（虚线框 = 还没落定）——**已送达、气泡还
 * 没来的也在里面**：那一段正是「发出去了、还没落进对话」的过程，抹掉它新发的
 * 消息就凭空消失一下再冒出来。可见期由服务端给，本视图不另设窗口。
 */
export function attachDeliveries(
  entries: readonly ConvEntry[],
  deliveries: readonly SessionMessageRow[],
): { thread: ConvEntry[]; outbox: SessionMessageRow[] } {
  const taken = new Set<string>();
  const claim = (entry: ConvEntry): SessionMessageRow | undefined => {
    // 回执记下了它命中的那条开轮事件 = 同一条消息的确定答案，不必比文案：重发只
    // 补的那记回车提交的是**整个输入框**（用户在终端里又敲了别的字），投递行记的
    // 原文与真正提交的文本可以差出一大截，比文案就永远认领不到、同一条显示两遍。
    if (entry.eventId !== undefined) {
      // 同一条 UPS 可能核销多条在途（宿主把连着发的几条合成一次提交）：它们全归
      // 这一条气泡，谁也不再留在队列尾巴上。
      const exact = deliveries.filter((m) => !taken.has(m.id) && m.ackedEventId === entry.eventId);
      if (exact.length > 0) {
        for (const m of exact) taken.add(m.id);
        return exact[0];
      }
    }
    let best: SessionMessageRow | undefined;
    let bestGap = CLAIM_MS;
    const entryAt = Date.parse(entry.at);
    for (const m of deliveries) {
      if (taken.has(m.id)) continue;
      // 时刻预滤提到文案比对之前：正则全文扫描是链里最贵的一笔，时刻窗外的
      // 候选（通常把候选降到 0–1 条）不必比。
      if (Math.abs(Date.parse(m.at) - entryAt) >= CLAIM_MS) continue;
      if (!claims(normalizedTextOf(entry), m.text, (m.attachments ?? []).map((a) => a.path ?? ''))) continue;
      const gap = Math.abs(Date.parse(m.at) - entryAt);
      if (gap < bestGap) {
        best = m;
        bestGap = gap;
      }
    }
    if (best) taken.add(best.id);
    return best;
  };
  const out: ConvEntry[] = entries.map((entry) => {
    if (entry.role !== 'user') return entry;
    const pipe = claim(entry);
    return pipe ? { ...entry, pipe } : entry;
  });
  // 没被气泡认领的一律留在队列里：「已送达」只说明交给了会话，不代表它已落进对话
  // （气泡随会话自己的 UPS 事件来）。认领即退场，同一条消息不会两处都露。
  const outbox = deliveries
    .filter((m) => !taken.has(m.id) && !supersededCommand(m, entries))
    .sort((a, b) => a.at.localeCompare(b.at));
  return { thread: out, outbox };
}

/**
 * 已执行的内建命令（宿主不回 UPS，`ackedEventId` 空）只是「这条执行过了」的短时
 * 回执。后面又来了用户 prompt ⇒ 它早已完成、也不该再占着对话尾巴的最新位置
 * （/rewind 之后新 prompt 下面还挂着一条「已执行 /rewind」）。它们没有认领事件可
 * 退场，只能按后继 prompt 撤。
 */
function supersededCommand(
  m: SessionMessageRow,
  entries: readonly ConvEntry[],
): boolean {
  if (m.status !== 'delivered' || m.acked !== true || m.ackedEventId != null) return false;
  const at = Date.parse(m.at);
  return entries.some((e) => e.role === 'user' && Date.parse(e.at) > at);
}

/** 还没落定的本地乐观行（发送那一拍插的；服务端可见列表里可能还没有它）。 */
/** 乐观行的最长驻留：超过它服务端还没接住（POST 丢了 / 行没建起来），就地清掉
 *  ——挂着一条永远「排队中」的僵尸比短暂消失更误导（2026-11-07 实测）。 */
const LOCAL_OPTIMISTIC_TTL_MS = 60_000;

function isLocalOptimistic(
  m: SessionMessageRow,
  sessionId: string,
  now: number,
): boolean {
  if (!(m.sessionId === sessionId && m.id.startsWith('local:'))) return false;
  if (m.status !== 'pending' && m.status !== 'opening') return false;
  // 超龄自清：浏览器时钟与 daemon 时钟无关紧要——期限从「行的出生时刻」起算，
  // 出生那一刻时钟差已经定死，60s 内时钟漂不出一个可感知的量。
  const age = now - Date.parse(m.at);
  return Number.isFinite(age) && age < LOCAL_OPTIMISTIC_TTL_MS;
}

/**
 * 全量刷新时保住还没落定的乐观行：拉起会话最长 15s 才真正投递，这期间服务端
 * 的可见列表里根本没有这条消息——整包替换会把刚发出去的气泡吞掉，等真正入队
 * 才又冒出来。服务端出现同文案的行即让位（此后照常由 ackedEventId/同文案认领
 * 接上气泡）；同文案连发按「一条服务端行只接一条乐观行」配对，不会把后一条提前
 * 顶掉。**不比时刻**：`m.at` 是浏览器钟、`r.at` 是 daemon 钟，两钟有差时
 * `r.at >= m.at` 永不成立 → 乐观行（「排队中」）与服务端行并排挂着，正是
 * 「发一条多出一条排队中」的来历。文案相同 + 服务端行在列表里 = 就是那条，
 * 让位不会错——比它早的同文案行（历史消息）只会出现在有 older 会话的列表里，
 * 而乐观行出生时列表里不可能有「未来的历史」。
 */
export function withLocalOptimistic(
  prev: readonly SessionMessageRow[] | null,
  rows: readonly SessionMessageRow[],
  sessionId: string,
  now: number = Date.now(),
): SessionMessageRow[] {
  const local = (prev ?? []).filter((m) => isLocalOptimistic(m, sessionId, now));
  if (local.length === 0) return [...rows];
  const claimed = new Set<string>();
  const known = new Set(
    (prev ?? []).filter((m) => !m.id.startsWith('local:')).map((m) => m.id),
  );
  const kept = local.filter((m) => {
    const hit = rows.find((r) => !claimed.has(r.id) && !known.has(r.id) && r.text === m.text);
    if (hit) {
      claimed.add(hit.id);
      return false;
    }
    return true;
  });
  return kept.length > 0 ? [...rows, ...kept] : [...rows];
}

/** 能不能从队列里移除。**在飞的 delivering 也能删**——投递卡住时它就是队头，压着
 *  后面每一条都发不出去，不给动手就永远解不开（删除会连泵闸一起解除，服务端那条
 *  落定回调发现行没了即收手）。running 删不掉：编排域的一条真实子进程，删行只是把
 *  活着的进程藏起来。**已发出且拿到回执（delivered + acked）删不掉**——会话那边
 *  已经收到了、气泡随后就来，删掉等于假装撤回一条已经进了对话的消息。**没回执的
 *  已发出行能删**：它正是压着整队的成因行，等到闸超时才有按钮等于把人锁住，而这一
 *  条多半压根没进去，留着只是化石。 */
export function removableOf(m: SessionMessageRow): boolean {
  if (m.status === 'running') return false;
  // 本地乐观行（含正在拉起被引用的会话的 opening）：还没进服务端队列，
  // 删除会打到不存在的 id
  if (m.status === 'opening' || m.id.startsWith('local:')) return false;
  if (m.status === 'delivered') {
    // 已回执但没有认领事件 = 宿主自己执行的内建命令（/rewind 之类），永远不会有
    // 气泡来接它；留着只会占在对话尾巴上，给手动移除。
    return m.acked !== true || m.ackedEventId == null;
  }
  return true;
}
