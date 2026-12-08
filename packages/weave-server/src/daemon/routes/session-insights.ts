import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path, { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness, type Harness } from '@weavecode/core';
import type { FileEdit } from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import { blockingPromptFor, commandsSurfaceFor, editSurfaceFor, narrationSurfaceFor, rewindSurfaceFor, activitySurfaceFor, usageSurfaceFor, widgetSurfaceFor } from '../../surfaces.js';
import { capFields } from '@weavecode/harness';
import type { HookEventRow } from '../../repositories/hook-events.js';
import type { ProjectRow } from '../../repositories/projects.js';
import { imageTypeOf, iframeTypeOf, BINARY_SNIFF_BYTES, PREVIEW_MAX_BYTES, PREVIEW_MAX_TEXT_BYTES } from './project-files.js';
import { handleFileCopyRoute } from '../system-clipboard.js';
import { resolveBindings, widgetServerConfigOf, callMcpTool } from '../widgets/binding.js';

/** 拖出/复制的单文件字节上限（dl=1）：预览 4MB 的上限是给渲染器的；OS 级
 *  文件拖走的是原样整份，64MB 覆盖构建产物与压缩包的真实体量。 */
const DRAG_FILE_MAX_BYTES = 64 * 1024 * 1024;

/** widget → host 工具调用代理的入参闸（widget 是第三方面，不该塞进无限体量）。 */
const WIDGET_ARGS_MAX_BYTES = 64 * 1024;
const WIDGET_ARGS_MAX_DEPTH = 8;
/** widget state 的落库体量闸（透明 JSON blob，防历史值无限膨胀）。 */
const WIDGET_STATE_MAX_BYTES = 256 * 1024;

/** JSON 值的嵌套深度。 */
function depthOf(value: unknown, seen = 0): number {
  if (seen > 32 || !value || typeof value !== 'object') return seen;
  let max = seen + 1;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) max = Math.max(max, depthOf(child, seen + 1));
  return max;
}

/**
 * 会话维度文件预览（气泡富预览的字节面）。定基与 resolve-path 同一套
 * （`resolveSessionPath`：`~` 展开家目录，相对路径按存在性在多档基准里取首个命中）；
 * 权限两档：
 * - 项目内 → 直接放行（与 /projects/:id/file 同一预览分派）。
 * - 项目外 → 证据闸：路径原文（及正反斜杠变体）必须在该会话对话正文里出现过
 *   才读字节——模型产物文本不能变成任意文件读取口，泄露面收敛到对话已暴露
 *   的内容。分派只认图片 / html·svg·pdf（恒 sandbox）/ 文本（截断），下载型
 *   与二进制不给内嵌（403/415），卡片前端回落路径链接。
 */
function sessionPathVariants(rel: string, abs: string): string[] {
  const variants = new Set<string>([rel, rel.replace(/\\/g, '/'), rel.replace(/\//g, '\\'), abs, abs.replace(/\\/g, '/')]);
  const home = os.homedir();
  if (abs.toLowerCase().startsWith(home.toLowerCase())) {
    const homeForm = '~' + abs.slice(home.length);
    variants.add(homeForm);
    variants.add(homeForm.replace(/\\/g, '/'));
  }
  return [...variants].filter((v) => v.length > 0);
}

/** 目录卡清单：目录不是字节面，回 JSON 清单（前端出图标+名称的文件夹卡）。 */
async function readSessionDirListing(
  res: ServerResponse,
  abs: string,
): Promise<void> {
  const { readdirSync } = await import('node:fs');
  let entries: { name: string; kind: 'file' | 'dir' }[];
  try {
    entries = readdirSync(abs, { withFileTypes: true })
      .slice(0, 200)
      .map((d) => ({ name: d.name, kind: d.isDirectory() ? ('dir' as const) : ('file' as const) }));
  } catch {
    entries = [];
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
  sendJson(res, 200, { kind: 'dir', entries });
}

async function readSessionPreviewFile(
  res: ServerResponse,
  abs: string,
  /** dl=1 时的原样字节面：传 rel 路径（拼 Content-Disposition 用），缺省 = 预览分派。 */
  dlRel?: string,
): Promise<boolean> {
  let info;
  try {
    info = statSync(abs);
  } catch {
    sendJson(res, 404, { error: 'Path not found' });
    return true;
  }
  if (info.isDirectory()) {
    await readSessionDirListing(res, abs);
    return true;
  }
  // zip：解压到 tmp（TTL 即「关闭即删」），回 JSON 清单 + 解压 key（成员读走
  // `?zip=<key>&entry=`，同一鉴权链）。
  if (/\.zip$/i.test(abs)) {
    const { createHash } = await import('node:crypto');
    const { extractZipForPreview } = await import('../zip-preview.js');
    try {
      const entries = extractZipForPreview(abs);
      const key = createHash('sha256').update(abs).digest('hex').slice(0, 16);
      sendJson(res, 200, { kind: 'zip', key, entries });
    } catch {
      sendJson(res, 415, { error: 'Not a readable zip' });
    }
    return true;
  }
  // 拖出/复制的字节面：不嗅探二进制、不截断；只拦「超出拖得动的体量」。
  if (dlRel !== undefined) {
    if (info.size > DRAG_FILE_MAX_BYTES) {
      sendJson(res, 413, { error: 'File too large to drag out' });
      return true;
    }
    const bytes = await readFile(abs);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.length),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURI(path.basename(dlRel))}`,
      'cache-control': 'private, max-age=60',
    });
    res.end(bytes);
    return true;
  }
  const image = imageTypeOf(abs);
  const iframe = iframeTypeOf(abs);
  if (info.size > PREVIEW_MAX_BYTES) {
    sendJson(res, 413, { error: 'File too large to preview' });
    return true;
  }
  let bytes = await readFile(abs);
  if (!image && !iframe) {
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      sendJson(res, 415, { error: 'Binary file' });
      return true;
    }
    if (bytes.length > PREVIEW_MAX_TEXT_BYTES) {
      const cut = bytes.subarray(0, PREVIEW_MAX_TEXT_BYTES);
      const nl = cut.lastIndexOf(10);
      bytes = nl > 0 ? cut.subarray(0, nl) : cut;
      res.setHeader('x-weave-truncated', '1');
    }
  }
  if (iframe) res.setHeader('content-security-policy', 'sandbox');
  res.writeHead(200, {
    'content-type': image ?? iframe ?? 'text/plain; charset=utf-8',
    'content-length': String(bytes.length),
    'cache-control': 'private, max-age=60',
  });
  res.end(bytes);
  return true;
}

async function handleSessionFilePreview(
  res: ServerResponse,
  deps: WeaveServerDeps,
  sessionId: string,
  url: URL,
): Promise<void> {
  const project = projectOfSession(res, deps, sessionId);
  if (!project) return;
  // 已解 zip 的成员文件读取（`zip=<hash16>&entry=...`）：同一鉴权链（会话归属
  // 闸已过），成员读只认解压目录里的安全名，不碰盘上任意路径。
  const zipKeyEarly = (url.searchParams.get('zip') ?? '').replace(/[^0-9a-f]/g, '');
  const zipEntryEarly = url.searchParams.get('entry');
  if (zipKeyEarly.length === 16 && zipEntryEarly) {
    const { readZipEntry } = await import('../zip-preview.js');
    try {
      const bytes = readZipEntry(zipKeyEarly, zipEntryEarly);
      const name = zipEntryEarly.split('/').pop() ?? 'entry';
      const image = imageTypeOf(name);
      const iframe = iframeTypeOf(name);
      if (iframe) res.setHeader('content-security-policy', 'sandbox');
      res.writeHead(200, {
        'content-type': image ?? iframe ?? 'text/plain; charset=utf-8',
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=60',
      });
      res.end(bytes);
    } catch {
      sendJson(res, 404, { error: 'Zip entry not found' });
    }
    return;
  }
  const rel = (url.searchParams.get('path') ?? '').trim();
  if (!rel) {
    sendJson(res, 400, { error: 'Missing "path" query' });
    return;
  }
  // dl=1 = 拖出/复制的字节面：跳过预览分派（截断/二进制 415），原样整份回 +
  // Content-Disposition（浏览器 DownloadURL 拖出靠它认文件名）。权限闸同一套。
  const dl = url.searchParams.get('dl') === '1';
  const events = deps.hookEvents!;
  const abs = resolveSessionPath(rel, pathBases(deps, sessionId, project));
  const inside = project.path.endsWith(path.sep)
    ? abs.startsWith(project.path)
    : abs.startsWith(project.path + path.sep) || abs === project.path;
  if (inside) {
    await readSessionPreviewFile(res, abs, dl ? rel : undefined);
    return;
  }
  // 项目外：证据闸——该会话对话正文里出现过这个路径（原文或变体）才放行
  const hit = sessionPathVariants(rel, abs).some((v) => events.sessionTextContains(sessionId, v));
  if (!hit) {
    sendJson(res, 403, { error: 'Path not mentioned in this conversation; inline preview denied' });
    return;
  }
  await readSessionPreviewFile(res, abs, dl ? rel : undefined);
}

/**
 * 会话洞察域路由（只读）：计划模式正文、提问前说明、命令候选、命令返显、改动汇总。
 * 数据源 = 各 harness 能力面（blockingPrompt / CommandsSurface / EditsSurface）+
 * hook 事件，server 只做按轮过滤与限额。
 */

/** 会话 → 项目：判定不过就写好响应并返回 null。
 *  未建档占位会话（懒建档宿主，sessionId = instanceId）库行查不到——经
 *  `unboundInstanceOf` 解析（与投递器同一闸）：活实例即会话，projectId 从实例账取。
 *  此闸是全部 `/sessions/:id/*` 读端点的唯一会话归属判定，改这里一处即全修。 */
function projectOfSession(
  res: ServerResponse,
  deps: WeaveServerDeps,
  sessionId: string,
): ProjectRow | null {
  if (!deps.hookSessions || !deps.hookEvents) {
    sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
    return null;
  }
  const session = deps.hookSessions.getBySessionId(sessionId);
  let projectId = session?.projectId ?? null;
  if (!session) {
    const unbound = deps.unboundInstanceOf?.(sessionId) ?? null;
    if (!unbound) {
      sendJson(res, 404, { error: 'Session not found' });
      return null;
    }
    projectId = unbound.projectId;
  }
  if (projectId == null) {
    sendJson(res, 400, { error: 'Session is not bound to a project' });
    return null;
  }
  const project = deps.projects.getById(projectId);
  if (!project) {
    sendJson(res, 404, { error: 'Project not found' });
    return null;
  }
  return project;
}

/** harness 归属 = 最新事件的 source（与 open-terminal / 投递器同口径）；
 *  占位会话无事件——从实例账取（与 projectOfSession 的 unbound 同源）。 */
function latestHarnessOf(deps: WeaveServerDeps, sessionId: string): Harness | null {
  const latest = deps.hookEvents?.listBySession(sessionId, 1);
  const src = latest?.[latest.length - 1]?.source;
  if (isHarness(src)) return src;
  return deps.unboundInstanceOf?.(sessionId)?.harness ?? null;
}

/** `~/` 前缀按本机家目录展开（气泡里模型常写 `~/.codex/...`；跨平台 homedir）。 */
function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** 会话 cwd：最近事件的 payload.cwd（模型报相对路径时它正站在那里），缺失回落项目根。 */
function sessionCwdOf(deps: WeaveServerDeps, sessionId: string, project: ProjectRow): string {
  for (const row of deps.hookEvents?.listBySession(sessionId, 8) ?? []) {
    try {
      const p = JSON.parse(row.payload) as { cwd?: unknown };
      if (typeof p.cwd === 'string' && p.cwd.trim()) return p.cwd;
    } catch {
      // 坏行跳过
    }
  }
  return project.path;
}

/**
 * 相对路径定基候选（按优先级）：本会话 cwd 祖先链 → 本项目根 → 其他已登记项目的
 * 根及其祖先。气泡里的路径可能引自别的工作区（2026-11-30 实测 `temp/ota-...` 的
 * 相对基准是另一项目的上级目录，本会话自己的祖先链够不着）；同一目录只留第一次
 * 出现的位置。
 */
function pathBases(deps: WeaveServerDeps, sessionId: string, project: ProjectRow): string[] {
  const roots = [sessionCwdOf(deps, sessionId, project), project.path];
  for (const p of deps.projects.list()) if (p.id !== project.id) roots.push(p.path);
  const out: string[] = [];
  for (const root of roots) {
    for (let dir = root, i = 0; i < 12; i++) {
      if (!out.includes(dir)) out.push(dir);
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return out;
}

/**
 * 相对路径逐档 stat，**第一个存在的**为准（只按 cwd 一处定基会 404——模型/引用
 * 常把相对路径写在更上层的仓库根上）；绝对路径与 `~` 按自身，不猜。全都不存在
 * 时回落第一档，由调用方如实 404。
 */
function resolveSessionPath(raw: string, bases: string[]): string {
  const rel = expandHome(raw.trim());
  if (path.isAbsolute(rel)) return path.normalize(rel);
  for (const base of bases) {
    const abs = path.resolve(base, rel);
    try {
      statSync(abs);
      return abs;
    } catch {
      // 候选不存在，继续
    }
  }
  return path.resolve(bases[0] ?? os.homedir(), rel);
}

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

/** 作答回显扫描窗口（最近事件条数）：问答是低频事件，覆盖最近几轮足够；全史
 *  翻旧账不值得（payload 解析成本随行数线性涨，与计划扫描同一条教训）。 */
const ANSWER_SCAN_WINDOW = 2_000;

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

/**
 * 改动汇总的取数上限：一次对话可以改几百处、整份 Write 也不小，全量回给浏览器
 * 只会把面板拖死。超长的单处裁掉尾巴（前端标「已截断」），总额用完就不再取。
 */
/** 子 agent 转录静默期（事件账缺账时的终态判据）：超过这么久没写 = 已结束。 */
const AGENT_STALE_MS = 120_000;

const EDIT_MAX_FIELD_CHARS = 200_000;
const EDIT_MAX_TOTAL_CHARS = 4_000_000;

/** 展示路径：项目内的给相对（posix 分隔），项目外的保留绝对路径。 */
function displayEditPath(abs: string, projectPath: string): string {
  const rel = path.relative(projectPath, abs);
  const inside = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  return (inside ? rel : abs).split(path.sep).join('/');
}

interface SessionEditHunk {
  before: string;
  after: string;
  at: string | null;
  /** 单处超长被裁了尾巴（前端标「已截断」，不假装是全份）。 */
  clamped?: true;
}

/**
 * 按轮取数的窗口（`?since=&until=`，语义 **(since, until]**）：since 是上一条回复
 * 的 hook 时刻——它比上一轮最后的转录条目**晚** ~1s（hook 记晚一步），严格大于
 * 才能把上一轮收尾的改动排除在外；until 取闭包保证这一轮一条不漏。`at` 缺失或
 * 解析不了的改动没法归轮，范围视图里不摆（不带参的「全部」照旧全给）。
 */
function parseIsoParam(raw: string | null): number | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

function editInRange(at: string | null, since: number | null, until: number | null): boolean {
  if (since === null && until === null) return true;
  if (!at) return false;
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return false;
  if (since !== null && t <= since) return false;
  if (until !== null && t > until) return false;
  return true;
}

/** 按文件汇总改动（首见序）；diff 还没算——那是 web 的事。 */
function summarizeEdits(
  records: readonly FileEdit[],
  projectPath: string,
): { files: Array<{ path: string; hunks: SessionEditHunk[] }>; hunks: number; truncated: boolean } {
  const files: Array<{ path: string; hunks: SessionEditHunk[] }> = [];
  const byPath = new Map<string, (typeof files)[number]>();
  let budget = EDIT_MAX_TOTAL_CHARS;
  let hunks = 0;
  let truncated = false;

  for (const record of records) {
    const clampedBefore = record.hunk.before.slice(0, EDIT_MAX_FIELD_CHARS);
    const clampedAfter = record.hunk.after.slice(0, EDIT_MAX_FIELD_CHARS);
    const clamped = clampedBefore.length < record.hunk.before.length || clampedAfter.length < record.hunk.after.length;
    if (clamped) truncated = true;
    const cost = clampedBefore.length + clampedAfter.length;
    if (cost > budget) {
      truncated = true;
      continue;
    }
    budget -= cost;
    const shown = displayEditPath(record.path, projectPath);
    let file = byPath.get(shown);
    if (!file) {
      file = { path: shown, hunks: [] };
      byPath.set(shown, file);
      files.push(file);
    }
    file.hunks.push({
      before: clampedBefore,
      after: clampedAfter,
      at: record.at,
      ...(clamped ? { clamped: true as const } : {}),
    });
    hunks++;
  }
  return { files, hunks, truncated };
}

/**
 * 会话洞察域路由。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleSessionInsightRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 计划模式：最近一次 ExitPlanMode 交出的计划正文（对话面板当气泡摆出来批阅）----
  const planMatch = pathname.match(/^\/sessions\/([^/]+)\/plan$/);
  if (planMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(planMatch[1]!);
    if (!deps.hookEvents) {
      sendJson(res, 503, { error: 'Hook ingestion unavailable' });
      return true;
    }
    // harness 归属 = 最新事件 source（同 open-terminal 口径）；没事件的会话没有计划
    const latest = deps.hookEvents.listBySession(sessionId, 1);
    const src = latest[latest.length - 1]?.source;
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
    const latestId = latest[latest.length - 1]?.id ?? 0;
    const events = deps.hookEvents;
    // 事件流 append-only ⇒ 会话最新事件 id 没变，这次的结果和上次一模一样。老
    // 会话翻旧计划要全量扫（3.8 万条事件 1.4s），而对话页每次切换回来都问一次。
    const cached = planCache.get(sessionId);
    if (cached && cached.latestId === latestId) {
      sendJson(res, 200, { plan: cached.plan });
      return true;
    }
    const remember = (plan: PlanPayload | null): true => {
      if (planCache.size >= PLAN_CACHE_MAX) planCache.clear();
      planCache.set(sessionId, { latestId, plan });
      sendJson(res, 200, { plan });
      return true;
    };
    const rowsOf = (tools: readonly string[], needle: string | null) => {
      const near = events.listByTools(sessionId, tools, needle, PLAN_SCAN, latestId - PLAN_SCAN_WINDOW);
      return near.length > 0 ? near : events.listByTools(sessionId, tools, needle, PLAN_SCAN);
    };
    const [commit] = scan(rowsOf([spec.tool], null));
    if (!commit) return remember(null);
    // 只认**提交之前**的那次写盘：之后的写盘属于下一轮计划，拿它当这一份的正文
    // 就是张冠李戴（同一个会话可以来回好几轮计划模式）。
    const [write] = scan(rowsOf(spec.writeTools, spec.fileHint)).filter(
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

  // ---- 路径解析（对话气泡里识别出的文件/目录路径，点击时验证）：定基见
  //  `resolveSessionPath`，stat 后回绝对路径与形态。路径来自前端正则识别的
  //  纯文本片段，server 只做存在性验证——不存在的如实 404，不猜。
  const resolvePathMatch = pathname.match(/^\/sessions\/([^/]+)\/resolve-path$/);
  if (resolvePathMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(resolvePathMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const rel = (url.searchParams.get('rel') ?? '').trim();
    if (!rel) {
      sendJson(res, 400, { error: 'Missing "rel" query' });
      return true;
    }
    const abs = resolveSessionPath(rel, pathBases(deps, sessionId, project));
    try {
      const st = statSync(abs);
      sendJson(res, 200, { path: abs, kind: st.isDirectory() ? 'dir' : 'file' });
    } catch {
      sendJson(res, 404, { error: 'Path not found' });
    }
    return true;
  }

  // ---- 气泡富预览字节面：GET ?path=<识别出的原文>（定基同 resolve-path）。 ----
  const sessionFileMatch = pathname.match(/^\/sessions\/([^/]+)\/file$/);
  if (sessionFileMatch && req.method === 'GET') {
    await handleSessionFilePreview(res, deps, decodeURIComponent(sessionFileMatch[1]!), url);
    return true;
  }

  // ---- 复制文件进系统剪贴板：POST { path }（本机访问专属，公共实现见
  //  system-clipboard.handleFileCopyRoute；本路由只出各自治闸：会话归属 +
  //  与 GET 面同一套定基/证据闸——路径是模型产物文本片段）。----
  const sessionCopyMatch = pathname.match(/^\/sessions\/([^/]+)\/file\/copy$/);
  if (sessionCopyMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(sessionCopyMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const bases = pathBases(deps, sessionId, project);
    const events = deps.hookEvents!;
    return handleFileCopyRoute(req, res, (rel) => {
      const abs = resolveSessionPath(rel, bases);
      const inside = project.path.endsWith(path.sep)
        ? abs.startsWith(project.path)
        : abs.startsWith(project.path + path.sep) || abs === project.path;
      if (inside) return { abs };
      // 项目外走证据闸：路径（原文或变体）在该会话对话正文里出现过才放行
      const hit = sessionPathVariants(rel, abs).some((v) => events.sessionTextContains(sessionId, v));
      return hit ? { abs } : { status: 403, error: 'Path not mentioned in this conversation; inline preview denied' };
    });
  }

  // ---- 打开气泡里识别出的路径：POST { path }（前端渲染时识别的那段原文）。
  //  与 resolve-path 同一套定基与验证；打开走 explorer 选中语义（文件选中、
  //  目录进入）。路径是模型产物文本片段，验证后才 spawn，绝不裸开。
  const openPathMatch = pathname.match(/^\/sessions\/([^/]+)\/open-path$/);
  if (openPathMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(openPathMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    let body: { path?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { path?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    if (!rel) {
      sendJson(res, 400, { error: 'Missing "path"' });
      return true;
    }
    const abs = resolveSessionPath(rel, pathBases(deps, sessionId, project));
    let st: import('node:fs').Stats;
    try {
      st = statSync(abs);
    } catch {
      sendJson(res, 404, { error: 'Path not found' });
      return true;
    }
    const { openInExplorer, openInDefaultApp } = await import('../opener/facade.js');
    // 目录 = 平台文件管理器进入；文件 = 默认软件直接打开（用户 2026-11-26 口径）。
    if (st.isDirectory()) {
      await openInExplorer(abs);
    } else {
      await openInDefaultApp(abs);
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ---- 提问前说明：阻塞提问（AskUserQuestion/计划确认）前模型写下的那段话 ----
  // 阻塞提问不发 Stop ⇒ hook 事件里没有它，转录是唯一来源（提取归 harness 面）。
  const preQMatch = pathname.match(/^\/sessions\/([^/]+)\/pre-question$/);
  if (preQMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(preQMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const spec = src ? blockingPromptFor(src) : null;
    const pre = await spec?.preQuestion?.(deps.sessionProbe?.transcriptPathOf(sessionId) ?? null);
    sendJson(res, 200, { preQuestion: pre ?? null });
    return true;
  }

  // ---- 作答回显：阻塞问答的落定笔里解析出的用户作答（hook 域没有 UPS，这段
  //  只在 PostToolUse 的 toolResponse 里——不解析对话面板就少一块）----
  const answersMatch = pathname.match(/^\/sessions\/([^/]+)\/answers$/);
  if (answersMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(answersMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const out: Array<{ at: string; question: string; answer: string }> = [];
    const src = latestHarnessOf(deps, sessionId);
    const spec = src ? blockingPromptFor(src) : null;
    if (spec?.parseAnswers && deps.hookEvents) {
      for (const row of deps.hookEvents.listBySession(sessionId, ANSWER_SCAN_WINDOW)) {
        let parsed0: { eventType?: unknown; toolName?: unknown; toolResponse?: unknown };
        try {
          parsed0 = JSON.parse(row.payload) as typeof parsed0;
        } catch {
          continue;
        }
        const payload = parsed0;
        const toolName = payload.toolName;
        if (
          payload.eventType !== 'PostToolUse' ||
          typeof toolName !== 'string' ||
          !spec.blockingTools.includes(toolName)
        ) {
          continue;
        }
        const parsed = spec.parseAnswers(toolName, payload.toolResponse ?? null);
        if (!parsed) continue;
        for (const a of parsed) out.push({ at: row.createdAt, ...a });
      }
    }
    sendJson(res, 200, { answers: out });
    return true;
  }

  // ---- 旁白：模型在一轮里的全部 assistant 正文（hook 域只有 Stop.lam 一个载体，
  // 中间输出只在转录里——对话气泡据此把「写工具后又补的那段」也摆出来）----
  const narrationMatch = pathname.match(/^\/sessions\/([^/]+)\/narration$/);
  if (narrationMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(narrationMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? narrationSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, narration: null });
      return true;
    }
    const narration = await surface.sessionNarration({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
    });
    sendJson(res, 200, { supported: narration !== null, narration });
    return true;
  }

  // ---- 对话回退：宿主 rewind 在转录里留的锚点（解析归 harness 面）——
  // 前端据此把被回退区间的气泡置灰保留展示 ----
  const rewindMatch = pathname.match(/^\/sessions\/([^/]+)\/rewinds$/);
  if (rewindMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(rewindMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? rewindSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, rewinds: null });
      return true;
    }
    const rewinds = await surface.sessionRewinds({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
    });
    sendJson(res, 200, { supported: rewinds !== null, rewinds });
    return true;
  }

  // ---- 回退点清单：当前分支上的用户 prompt（转录驱动，revert 直退通道的列表源）----
  const rewindPointsMatch = pathname.match(/^\/sessions\/([^/]+)\/rewind\/points$/);
  if (rewindPointsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(rewindPointsMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? rewindSurfaceFor(src) : null;
    if (!surface?.sessionRewindPoints) {
      sendJson(res, 200, { supported: false, points: null });
      return true;
    }
    const points = await surface.sessionRewindPoints({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
    });
    sendJson(res, 200, { supported: points !== null, points });
    return true;
  }

  // ---- 会话用量：各轮 token 计量（只活在转录/rollout，读取恒被动、不落库）----
  const usageMatch = pathname.match(/^\/sessions\/([^/]+)\/usage$/);
  if (usageMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(usageMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? usageSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, usage: null });
      return true;
    }
    const usage = await surface.sessionUsage({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
    });
    sendJson(res, 200, { supported: usage !== null, usage });
    return true;
  }

  // ---- 聊天窗口 `/` 的命令候选：内建 + 项目/用户命令 + skill（发现规则归 harness）----
  const commandsMatch = pathname.match(/^\/sessions\/([^/]+)\/commands$/);
  if (commandsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(commandsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? commandsSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, commands: [], inputModes: [] });
      return true;
    }
    sendJson(res, 200, {
      supported: true,
      commands: await surface.list({ projectPath: project.path }),
      // 输入框的命令形态（`/` 命令、claude 的 `!` bash 模式）：前端据此上色，
      // 投递侧按同一张表判回执窗口——web 不自带 harness 的触发符知识。
      inputModes: surface.inputModes,
    });
    return true;
  }

  // ---- 命令执行的返显：内建命令不发 hook 事件，只有转录记着 ----
  const execMatch = pathname.match(/^\/sessions\/([^/]+)\/command-executions$/);
  if (execMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(execMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? commandsSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, executions: null });
      return true;
    }
    const executions = await surface.executions(deps.sessionProbe?.transcriptPathOf(sessionId) ?? null);
    sendJson(res, 200, { supported: executions !== null, executions });
    return true;
  }

  // ---- 会话活动（第 21 能力槽 activity）：子 agent / 任务清单 / 后台 shell。
  // 合账：meta 与路径归 surface 文件面，running/completed 状态归 server 事件账
  // （ActivityTracker）。**存量只认「当前还在的」**（用户裁决）：子 agent 看转录
  // 文件、任务清单看 tasks 目录、shell 看最近一次 background_tasks 快照——
  // 已移除的一律不显示，不管运行状态。----
  const activityMatch = pathname.match(/^\/sessions\/([^/]+)\/activity$/);
  if (activityMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(activityMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? activitySurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, {
        supported: false,
        agents: null,
        tasks: null,
        shells: null,
        crons: null,
        backgroundSessions: null,
        workflows: null,
        messages: null,
      });
      return true;
    }
    const fileFace = await surface.sessionActivity({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
      projectPath: project.path,
    });
    // 支持范围归面（`surface.kinds`）：不同 harness 报的活动类不一样，不与 claude
    // 对齐——未声明的类不合账不下发（web 据此不摆分组）；声明 shells/messages
    // 的前提是事件面也建了（这两类的账全靠 server frameFacts 喂）。
    const kinds = new Set(surface.kinds);
    const agents = kinds.has('agents') ? deps.activityTracker?.agentsOf(sessionId) : undefined;
    const shells = kinds.has('shells') ? deps.activityTracker?.shellsOf(sessionId) : undefined;
    // 账上没有的子 agent（daemon 重启后窗口外、或 spawn/stop 帧都没采到）：子 agent
    // 必在父会话某一轮内活着 ⇒ 父会话不忙时一律 completed；忙时再看转录静默期
    // （超过 AGENT_STALE_MS 没写 = 已结束，避免历史转录永远挂着 running）。
    const busy = deps.hookSessions?.getBySessionId(sessionId)?.turnOpen === true;
    const mergedAgents = (fileFace?.agents ?? []).map((a) => {
      const t = agents?.get(a.agentId);
      if (t) return { ...a, status: t.status };
      const idleMs = a.updatedAt ? Date.now() - Date.parse(a.updatedAt) : Number.POSITIVE_INFINITY;
      const status = !busy || idleMs > AGENT_STALE_MS ? ('completed' as const) : ('running' as const);
      return { ...a, status };
    });
    // 任务清单：只认文件面（宿主清空目录 = 清单没了，事件账不再重建）。
    const tasks = kinds.has('tasks') ? (fileFace?.tasks ?? null) : null;
    // crons 合账：事件账（hook 快照，整账替换语义）为主，文件面 durable 行兜底
    // ——同 id 快照让位（快照更新）。durable 行的 source 已在 surface 标好。
    const snapshotCrons = kinds.has('crons') ? (deps.activityTracker?.cronsOf(sessionId) ?? []) : [];
    const snapshotIds = new Set(snapshotCrons.map((c) => c.cron.id));
    const durableCrons = (fileFace?.crons ?? []).filter((c) => !snapshotIds.has(c.id));
    // workflows 合账：磁盘面（journal 解析出 phases）∪ 快照面（name/status 权威），
    // 同 runId 快照行补名与状态、磁盘行出阶段结构。合账前补采别名（回执滑出
    // seed 窗口的长会话——重启后taskId↔runId 映射靠这里补全，双行才合得拢）。
    if (kinds.has('workflows')) deps.activityTracker?.ensureWorkflowAliases(sessionId);
    const trackedWorkflows = kinds.has('workflows') ? deps.activityTracker?.workflowsOf(sessionId) : undefined;
    const diskWorkflows = fileFace?.workflows ?? [];
    const mergedWorkflows = [
      ...(trackedWorkflows ?? new Map()).values(),
      ...diskWorkflows.filter((w) => !trackedWorkflows?.has(w.runId)),
    ].map((w) => {
      const disk = diskWorkflows.find((d) => d.runId === w.runId);
      return {
        runId: w.runId,
        ...(w.name ? { name: w.name } : {}),
        ...(w.description ? { description: w.description } : {}),
        status: w.status,
        ...(disk?.phases?.length ? { phases: disk.phases } : {}),
        ...(disk?.startedAt ? { startedAt: disk.startedAt, updatedAt: disk.updatedAt } : {}),
      };
    });
    sendJson(res, 200, {
      supported: true,
      kinds: [...surface.kinds],
      agents: kinds.has('agents') ? mergedAgents : null,
      tasks,
      shells: kinds.has('shells')
        ? [...(shells?.values() ?? [])].map((s) => ({
            taskId: s.taskId,
            ...(s.command ? { command: s.command } : {}),
            ...(s.description ? { description: s.description } : {}),
            status: s.status,
            lastSeenAt: s.lastSeenAt,
          }))
        : null,
      crons: kinds.has('crons')
        ? [...snapshotCrons.map((c) => ({ ...c.cron, source: 'session' as const })), ...durableCrons]
        : null,
      backgroundSessions: kinds.has('backgroundSessions') ? (fileFace?.backgroundSessions ?? null) : null,
      workflows: kinds.has('workflows') && mergedWorkflows.length > 0 ? mergedWorkflows : null,
      messages: kinds.has('messages') ? (deps.activityTracker?.messagesOf(sessionId) ?? null) : null,
    });
    return true;
  }

  // ---- 子 agent 详情：读它自己的转录（增量 offset；白名单 = subagents 目录内）----
  const agentTranscriptMatch = pathname.match(/^\/sessions\/([^/]+)\/agents\/([^/]+)\/transcript$/);
  if (agentTranscriptMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(agentTranscriptMatch[1]!);
    const agentId = agentTranscriptMatch[2]!.replace(/[^A-Za-z0-9-]/g, '');
    if (!agentId || !projectOfSession(res, deps, sessionId)) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? activitySurfaceFor(src) : null;
    const dir = surface?.subagentsDirOf(deps.sessionProbe?.transcriptPathOf(sessionId) ?? null);
    if (!surface || !dir) {
      sendJson(res, 404, { error: 'Agent transcript not found' });
      return true;
    }
    const offsetRaw = url.searchParams.get('offset');
    const offset = offsetRaw !== null && Number.isFinite(Number(offsetRaw)) ? Number(offsetRaw) : undefined;
    const result = await surface.agentTranscript({ transcriptPath: join(dir, `agent-${agentId}.jsonl`), ...(offset !== undefined ? { offset } : {}) });
    if (!result) {
      sendJson(res, 404, { error: 'Agent transcript not found' });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  // ---- 后台 shell 输出：tail 现读（路径由 surface 从盘上扫，绝不由会话 id 拼）----
  const shellOutputMatch = pathname.match(/^\/sessions\/([^/]+)\/shells\/([^/]+)\/output$/);
  if (shellOutputMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(shellOutputMatch[1]!);
    const taskId = shellOutputMatch[2]!.replace(/[^A-Za-z0-9-]/g, '');
    const project = projectOfSession(res, deps, sessionId);
    if (!taskId || !project) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? activitySurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 404, { error: 'Shell output not found' });
      return true;
    }
    // cwd = 项目路径（tmp 目录名的派生源；hook payload.raw.cwd 会漂，以项目为准）。
    const result = await surface.shellOutput({ taskId, sessionId, cwd: project.path });
    if (!result) {
      sendJson(res, 404, { error: 'Shell output not found' });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  // ---- 会话改动汇总：这次对话改了哪些文件、每处改了什么（diff 由 web 现算）----
  // 改动记在各 harness 自己的账本里（claude = 转录的 Edit/Write 调用），故取数走
  // 能力面；没有这个面的 harness 答 null，前端据此说明「为什么这里什么都没有」。
  const editsMatch = pathname.match(/^\/sessions\/([^/]+)\/edits$/);
  if (editsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(editsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? editSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { files: null, hunks: 0, truncated: false, reason: 'unsupported' });
      return true;
    }
    const records = await surface.sessionEdits({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
    });
    if (!records) {
      sendJson(res, 200, { files: null, hunks: 0, truncated: false, reason: 'unreadable' });
      return true;
    }
    // 按轮取数：前端把「上一次回复 → 这一次回复」的窗口带上来（不带 = 全部）
    const since = parseIsoParam(url.searchParams.get('since'));
    const until = parseIsoParam(url.searchParams.get('until'));
    const ranged = since !== null || until !== null ? records.filter((r) => editInRange(r.at, since, until)) : records;
    sendJson(res, 200, summarizeEdits(ranged, project.path));
    return true;
  }

  // ---- MCP App widget：载体调用清单（绑定解析归 daemon，claude 转录不落 _meta）----
  const widgetsMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets$/);
  if (widgetsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(widgetsMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
    const surface = src ? widgetSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, calls: null });
      return true;
    }
    const calls = await surface.sessionWidgets({
      sessionId,
      transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
    });
    if (!calls) {
      sendJson(res, 200, { supported: true, calls: null });
      return true;
    }
    const bindings = await resolveBindings(calls, src!, project.path);
    sendJson(res, 200, { supported: true, calls, bindings });
    return true;
  }

  // ---- widget → host 工具调用代理：widget 只能调自己绑定过的 (server, tool) ----
  const widgetToolCallMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/tool-call$/);
  if (widgetToolCallMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(widgetToolCallMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = latestHarnessOf(deps, sessionId);
    if (!src) {
      sendJson(res, 409, { error: 'Session harness unknown' });
      return true;
    }
    let body: { server?: unknown; tool?: unknown; args?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const server = typeof body.server === 'string' ? body.server : '';
    const tool = typeof body.tool === 'string' ? body.tool : '';
    if (!server || !tool) {
      sendJson(res, 400, { error: 'Missing "server" or "tool"' });
      return true;
    }
    const argsStr = JSON.stringify(body.args ?? {});
    if (argsStr.length > WIDGET_ARGS_MAX_BYTES || depthOf(body.args ?? {}) > WIDGET_ARGS_MAX_DEPTH) {
      sendJson(res, 413, { error: 'Widget tool-call args exceed limits' });
      return true;
    }
    const cfg = await widgetServerConfigOf(src, server, project.path);
    if (!cfg) {
      sendJson(res, 404, { error: `MCP server "${server}" is not configured` });
      return true;
    }
    // 闸①：(server, tool) 必须在该会话的绑定表内——widget 不能借此面调任意工具
    const surface = widgetSurfaceFor(src);
    const calls = surface
      ? await surface.sessionWidgets({
          sessionId,
          transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
        })
      : null;
    const bound = calls?.some((c) => c.server === server && c.tool === tool) ?? false;
    const bindings = bound ? await resolveBindings(calls!, src, project.path) : [];
    const declared = bindings.find((b) => b.server === server && b.tool === tool)?.widget != null;
    if (!bound || !declared) {
      sendJson(res, 403, { error: `Tool "${server}/${tool}" is not a widget-bound tool of this session` });
      return true;
    }
    try {
      const result = await callMcpTool(server, cfg, tool, body.args ?? {});
      sendJson(res, 200, { result: capFields(result) });
    } catch (err) {
      sendJson(res, 502, { error: err instanceof Error ? err.message : 'MCP tool call failed' });
    }
    return true;
  }

  // ---- widget 数据读写（SEP-1865 state）：透明 JSON blob，跟会话走 ----
  const widgetStateMatch = pathname.match(/^\/sessions\/([^/]+)\/widgets\/state$/);
  if (widgetStateMatch) {
    const sessionId = decodeURIComponent(widgetStateMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const uri = url.searchParams.get('uri') ?? '';
    if (!uri.startsWith('ui://')) {
      sendJson(res, 400, { error: 'Missing "uri" (ui:// scheme) query parameter' });
      return true;
    }
    if (!deps.widgetStates) {
      sendJson(res, 503, { error: 'Widget state subsystem unavailable' });
      return true;
    }
    if (req.method === 'GET') {
      const row = deps.widgetStates.get(sessionId, uri);
      sendJson(res, 200, { state: row ? JSON.parse(row.state) : null, updatedAt: row?.updatedAt ?? null });
      return true;
    }
    if (req.method === 'PUT') {
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const stateStr = JSON.stringify(body ?? null);
      if (stateStr.length > WIDGET_STATE_MAX_BYTES) {
        sendJson(res, 413, { error: 'Widget state exceeds size limit' });
        return true;
      }
      const row = deps.widgetStates.upsert(sessionId, uri, stateStr);
      sendJson(res, 200, { state: JSON.parse(row.state), updatedAt: row.updatedAt });
      return true;
    }
  }

  return false;
}
