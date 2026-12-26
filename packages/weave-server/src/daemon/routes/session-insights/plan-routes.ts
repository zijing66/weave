import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import { blockingPromptFor } from '../../../surfaces.js';
import type { HookEventRow } from '../../../repositories/hook-events.js';

/** 计划扫描窗口（最近的提交/写盘调用条数；一次计划模式只留最近的一两份）。 */
const PLAN_SCAN = 20;
/**
 * 渐进扫描的事件窗口：先只扫最近这么多条。`payload LIKE` 用不上索引，成本随
 * 行数线性涨（3.8 万条事件的会话全量扫 0.7s）；计划总在最近几轮出现，先扫
 * 一段就够，没有才退回全量。
 */
const PLAN_SCAN_WINDOW = 2_000;
/** 计划正文缓存：按会话记「最新事件 id → 结果」，满了整体清空（够用即可）。 */
const PLAN_CACHE_MAX = 200;
type PlanPayload = { eventId: number; at: string; text: string };
const planCache = new Map<string, { latestId: number; plan: PlanPayload | null }>();
/** 计划正文上限：超了截断（气泡要能渲染，别把几 MB 的文档塞进响应）。 */
const PLAN_MAX_CHARS = 200_000;

/** 事件 payload 里的工具三元组（坏 JSON → 全 null，交给 spec 判「不是计划」）。 */
function payloadTools(payload: string): [string | null, unknown, unknown] {
  try {
    const p = JSON.parse(payload) as { toolName?: unknown; toolInput?: unknown; toolResponse?: unknown };
    return [typeof p.toolName === 'string' ? p.toolName : null, p.toolInput ?? null, p.toolResponse ?? null];
  } catch {
    return [null, null, null];
  }
}

/** 现读计划文件（批准后宿主已删 = null；读不到不该让整条路由失败）。 */
function readPlanFile(filePath: string | null): string | null {
  if (!filePath) return null;
  try {
    const text = readFileSync(filePath, 'utf8');
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

/** 计划模式路由：最近一次 ExitPlanMode 交出的计划正文。返回 true = 认领。 */
export async function handleSessionPlanRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // ---- 计划模式：最近一次 ExitPlanMode 交出的计划正文（对话面板当气泡摆出来批阅）----
  const planMatch = pathname.match(/^\/sessions\/([^/]+)\/plan$/);
  if (!planMatch || req.method !== 'GET') return false;
  const sessionId = decodeURIComponent(planMatch[1]!);
  if (!deps.hookEvents) {
    sendJson(res, 503, { error: 'Hook ingestion unavailable' });
    return true;
  }
  // harness 归属 = 最新事件 source（同 open-terminal 口径）；没事件的会话没有计划
  const latest = deps.dbReads
    ? await deps.dbReads.latestBySession(sessionId)
    : deps.hookEvents.latestMetaBySession(sessionId);
  const src = latest?.source;
  const spec = isHarness(src) ? (blockingPromptFor(src)?.plan ?? null) : null;
  if (!spec) {
    sendJson(res, 200, { plan: null });
    return true;
  }
  // 正文两条来源：提交那次调用自己带的（老模型）/ 写计划文件那次调用带的
  // （2.1.296 起 tool_input 恒空，正文只在 Write 的 content 里）。事件里都没有
  // 就现读计划文件——它只在计划待批阅期间存在，批准后宿主会删。
  const scan = (rows: ReadonlyArray<Pick<HookEventRow, 'id' | 'createdAt' | 'payload'>>) =>
    rows.flatMap((row) => {
      const draft = spec.draftOf(...payloadTools(row.payload));
      return draft ? [{ row, draft }] : [];
    });
  // 渐进扫描：计划类工具在事件流里很稀有，全量按 payload LIKE 扫要读几十 MB
  // （3.8 万条事件的会话实测 0.7s）。先扫最近 PLAN_SCAN_WINDOW 条，命中就不用
  // 翻全史；没有才退回全量（老会话翻旧计划仍能找到）。
  const latestId = latest?.id ?? 0;
  const events = deps.hookEvents;
  const listTools = (tools: readonly string[], needle: string | null, limit: number, sinceId?: number) =>
    deps.dbReads
      ? deps.dbReads.listByTools(sessionId, tools, needle, limit, sinceId)
      : Promise.resolve(events.listByTools(sessionId, tools, needle, limit, sinceId));
  // 事件流 append-only ⇒ 会话最新事件 id 没变，这次的结果和上次一模一样。老
  // 会话翻旧计划要全量扫（3.8 万条事件 1.4s），而对话页每次切换回来都问一次。
  const cached = planCache.get(sessionId);
  if (cached && cached.latestId === latestId) {
    sendJson(res, 200, { plan: cached.plan });
    return true;
  }
  if (cached && (await listTools([spec.tool], null, 1, cached.latestId)).length === 0) {
    if (planCache.size >= PLAN_CACHE_MAX) planCache.clear();
    planCache.set(sessionId, { latestId, plan: cached.plan });
    sendJson(res, 200, { plan: cached.plan });
    return true;
  }
  const remember = (plan: PlanPayload | null): true => {
    if (planCache.size >= PLAN_CACHE_MAX) planCache.clear();
    planCache.set(sessionId, { latestId, plan });
    sendJson(res, 200, { plan });
    return true;
  };
  const rowsOf = async (tools: readonly string[], needle: string | null) => {
    const near = await listTools(tools, needle, PLAN_SCAN, latestId - PLAN_SCAN_WINDOW);
    return near.length > 0 ? near : listTools(tools, needle, PLAN_SCAN);
  };
  const [commit] = scan(await rowsOf([spec.tool], null));
  if (!commit) return remember(null);
  // 只认**提交之前**的那次写盘：之后的写盘属于下一轮计划，拿它当这一份的正文
  // 就是张冠李戴（同一个会话可以来回好几轮计划模式）。
  const [write] = scan(await rowsOf(spec.writeTools, spec.fileHint)).filter(
    (w) => w.row.id < commit.row.id,
  );
  const text =
    commit.draft.text ??
    readPlanFile(commit.draft.filePath) ??
    write?.draft.text ??
    readPlanFile(write?.draft.filePath ?? null);
  if (!text) return remember(null);
  return remember({
    eventId: commit.row.id,
    at: commit.row.createdAt,
    text: text.slice(0, PLAN_MAX_CHARS),
  });
}
