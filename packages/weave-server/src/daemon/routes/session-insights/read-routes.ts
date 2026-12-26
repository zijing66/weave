import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FileEdit } from '@weavecode/harness';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import {
  commandsSurfaceFor,
  editSurfaceFor,
  narrationSurfaceFor,
  recapSurfaceFor,
  rewindSurfaceFor,
  usageSurfaceFor,
} from '../../../surfaces.js';
import { latestHarnessOf, projectOfSession } from './context.js';

/**
 * 改动汇总的取数上限：一次对话可以改几百处、整份 Write 也不小，全量回给浏览器
 * 只会把面板拖死。超长的单处裁掉尾巴（前端标「已截断」），总额用完就不再取。
 */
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
 * 会话能力面只读路由：旁白、回退锚点/回退点、用量、命令候选/返显、改动汇总。
 * 返回 true = 本路由认领。
 */
export async function handleSessionReadRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 旁白：模型在一轮里的全部 assistant 正文（hook 域只有 Stop.lam 一个载体，
  // 中间输出只在转录里——对话气泡据此把「写工具后又补的那段」也摆出来）----
  const narrationMatch = pathname.match(/^\/sessions\/([^/]+)\/narration$/);
  if (narrationMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(narrationMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : null;
    const beforeSeqRaw = url.searchParams.get('beforeSeq');
    const beforeSeq =
      beforeSeqRaw !== null && Number.isFinite(Number(beforeSeqRaw)) && Number(beforeSeqRaw) > 0
        ? Math.floor(Number(beforeSeqRaw))
        : undefined;
    const generationRaw = url.searchParams.get('generation');
    const generation =
      generationRaw !== null && Number.isFinite(Number(generationRaw))
        ? Math.floor(Number(generationRaw))
        : undefined;
    if (limit !== null && src && deps.transcriptStore) {
      const page = await deps.transcriptStore.narrationPage(sessionId, src, transcriptPath, {
        limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(generation !== undefined ? { generation } : {}),
      });
      if (page.narration !== null) {
        sendJson(res, 200, page);
        return true;
      }
    }
    const stored = src && deps.transcriptStore
      ? await deps.transcriptStore.narration(sessionId, src, transcriptPath)
      : null;
    if (stored !== null) {
      sendJson(res, 200, {
        supported: true,
        narration: stored,
        hasMore: false,
        nextBeforeSeq: null,
        generation: null,
        reset: false,
      });
      return true;
    }
    const surface = src ? narrationSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, narration: null, hasMore: false, nextBeforeSeq: null, generation: null, reset: false });
      return true;
    }
    const narration = await surface.sessionNarration({ sessionId, transcriptPath });
    sendJson(res, 200, {
      supported: narration !== null,
      narration,
      hasMore: false,
      nextBeforeSeq: null,
      generation: null,
      reset: false,
    });
    return true;
  }

  // ---- 会话 recap：宿主自动生成的最近一条回顾（claude = away_summary）----
  const recapMatch = pathname.match(/^\/sessions\/([^/]+)\/recap$/);
  if (recapMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(recapMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const stored = src && deps.transcriptStore
      ? await deps.transcriptStore.recap(sessionId, src, transcriptPath)
      : undefined;
    if (stored !== undefined) {
      sendJson(res, 200, { supported: true, recap: stored });
      return true;
    }
    const surface = src ? recapSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, recap: null });
      return true;
    }
    const recap = await surface.sessionRecap({ sessionId, transcriptPath });
    sendJson(res, 200, { supported: true, recap });
    return true;
  }

  // ---- 对话回退：宿主 rewind 在转录里留的锚点（解析归 harness 面）——
  // 前端据此把被回退区间的气泡置灰保留展示 ----
  const rewindMatch = pathname.match(/^\/sessions\/([^/]+)\/rewinds$/);
  if (rewindMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(rewindMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const stored = src && deps.transcriptStore
      ? await deps.transcriptStore.rewinds(sessionId, src, transcriptPath)
      : null;
    if (stored !== null) {
      sendJson(res, 200, { supported: true, rewinds: stored });
      return true;
    }
    const surface = src ? rewindSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, rewinds: null });
      return true;
    }
    const rewinds = await surface.sessionRewinds({ sessionId, transcriptPath });
    sendJson(res, 200, { supported: rewinds !== null, rewinds });
    return true;
  }

  // ---- 回退点清单：当前分支上的用户 prompt（转录驱动，revert 直退通道的列表源）----
  const rewindPointsMatch = pathname.match(/^\/sessions\/([^/]+)\/rewind\/points$/);
  if (rewindPointsMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(rewindPointsMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const stored = src && deps.transcriptStore
      ? await deps.transcriptStore.rewindPoints(sessionId, src, transcriptPath)
      : null;
    if (stored !== null) {
      sendJson(res, 200, { supported: true, points: stored });
      return true;
    }
    const surface = src ? rewindSurfaceFor(src) : null;
    if (!surface?.sessionRewindPoints) {
      sendJson(res, 200, { supported: false, points: null });
      return true;
    }
    const points = await surface.sessionRewindPoints({ sessionId, transcriptPath });
    sendJson(res, 200, { supported: points !== null, points });
    return true;
  }

  // ---- 会话用量：各轮 token 计量（只活在转录/rollout，读取恒被动、不落库）----
  const usageMatch = pathname.match(/^\/sessions\/([^/]+)\/usage$/);
  if (usageMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(usageMatch[1]!);
    if (!projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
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
    const src = await latestHarnessOf(deps, sessionId);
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
    const src = await latestHarnessOf(deps, sessionId);
    const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
    const stored = src && deps.transcriptStore
      ? await deps.transcriptStore.commands(sessionId, src, transcriptPath)
      : null;
    if (stored !== null) {
      sendJson(res, 200, { supported: true, executions: stored });
      return true;
    }
    const surface = src ? commandsSurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, { supported: false, executions: null });
      return true;
    }
    const executions = await surface.executions(transcriptPath);
    sendJson(res, 200, { supported: executions !== null, executions });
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
    const src = await latestHarnessOf(deps, sessionId);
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

  return false;
}
