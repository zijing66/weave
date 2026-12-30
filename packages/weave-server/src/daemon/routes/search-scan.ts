import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';
import { isHarness, type Harness } from '@weavecode/core';
import { projectInScope } from '../caller-scope.js';
import { transcriptProbeFor } from '../../surfaces.js';
import { matchPaths, searchIndexFor, type FileIndex } from '../project-files.js';
import type { WeaveServerDeps } from '../server.js';
import type { ParsedQuery } from '../search-query.js';
import type { GroupSink } from '../search-session.js';

/** 聊天命中的展示窗口：命中点前后各留这么多字符（正文可能几千字，只给看得到的）。 */
export const MESSAGE_CONTEXT_CHARS = 80;

/** 聚合兼容模式（无 group 参数）沿用的旧上限。 */
export const LIMIT_SESSIONS = 8;
export const LIMIT_MESSAGES = 12;
export const LIMIT_FILES_PER_PROJECT = 6;
export const LIMIT_FILES_TOTAL = 18;
export const LIMIT_CONTENT_TOTAL = 12;
export const LIMIT_CONTENT_PER_PROJECT = 4;

/** 分组懒加载模式下单项目的内容/文件命中上限（总上限由会话缓冲 300 兜）。 */
export const GROUP_CONTENT_PER_PROJECT = 40;
export const GROUP_FILES_PER_PROJECT = 60;

/** 文件名索引可容忍的陈旧窗（搜索路传 24h；git 指纹不符仍会拒）。 */
export const FILE_INDEX_MAX_STALE_MS = 24 * 60 * 60_000;

/** rg 单文件命中上限与两档单枪超时（转录普遍 100MB+，实测 178MB 亚秒级；项目
 *  目录内容扫逐项目限时，慢项目不拖其他项目）。 */
const RG_MAX_COUNT = 10;
/** 聊天记录路要解析后过滤工具行，命中行给的余量比文件内容路大。 */
const RG_MESSAGE_MAX_COUNT = 100;
const RG_TIMEOUT_MS = 8_000;
const RG_CONTENT_TIMEOUT_MS = 3_000;
/** 单枪 argv 里的文件数上限（Windows 命令行 ~32k 字符，路径各百来字，256 稳妥）。 */
const RG_BATCH = 256;
const RG_MAX_CONCURRENT = 6;
const CONTENT_PROJECT_CONCURRENCY = 4;

/** 内容扫排除目录（与 project-files.ts 的 SKIP_DIRS 同清单——文件浏览器看得
 *  到的文件与内容路搜得到的文件同一口径）。 */
const CONTENT_EXCLUDE_GLOBS = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  'coverage',
  '.turbo',
].map((d) => `!${d}/**`);

/** 搜索依赖切片。 */
export type SearchDeps = Pick<WeaveServerDeps, 'sessionProbe'> & {
  hookEvents: NonNullable<WeaveServerDeps['hookEvents']>;
  hookSessions: NonNullable<WeaveServerDeps['hookSessions']>;
};

export interface SearchProject {
  id: number;
  name: string;
  path: string;
}

export interface SearchContext {
  deps: SearchDeps;
  parsed: ParsedQuery;
  projectFilter: Set<number> | null;
  sessionFilter: Set<string> | null;
  allowedProjects: SearchProject[];
}

export interface SearchSessionHit {
  sessionId: string;
  projectId: number | null;
  title: string | null;
}

export interface SearchMessageHit {
  hitId: string;
  eventId: number;
  sessionId: string | null;
  projectId: number;
  harness: Harness | null;
  eventType: string;
  at: string;
  /** 命中窗口（命中点前后各 MESSAGE_CONTEXT_CHARS 字符；不足即全文）。 */
  text: string;
  /** 命中起点在 `text` 内的偏移（前端高亮用）。 */
  offset: number;
  /** 正文比窗口长（前端提示「截断」）。 */
  clipped: boolean;
}

export interface SearchFileHit {
  projectId: number;
  path: string;
  kind: 'file' | 'dir';
  ranges: [number, number][];
  rank: number;
}

/** 一条文件内容命中（rg 直扫项目目录；path 相对项目根、正斜杠）。 */
export interface SearchContentHit {
  hitId: string;
  projectId: number;
  path: string;
  line: number;
  /** 命中行窗口（命中点前后各 MESSAGE_CONTEXT_CHARS 字符）。 */
  text: string;
  /** 命中起点在 `text` 内的偏移（前端高亮用）。 */
  offset: number;
  /** 行比窗口长。 */
  clipped: boolean;
}

/** 多词 AND 的过滤判据：每词都命中且不含任一排除词（大小写不敏感）。 */
export function linePasses(needle: string, terms: readonly string[], excludes: readonly string[]): boolean {
  const lower = needle.toLowerCase();
  return (
    terms.every((t) => lower.includes(t.toLowerCase())) &&
    !excludes.some((x) => lower.includes(x.toLowerCase()))
  );
}

/** 路径归一（分隔符 + 大小写）——hook 上报反斜杠、rg 输出正斜杠，同文件两副面孔。 */
function normPath(p: string): string {
  return p.replaceAll('\\', '/').toLowerCase();
}

let rgActive = 0;
const rgWaiters: Array<() => void> = [];

async function withRgSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new Error('aborted');
  if (rgActive >= RG_MAX_CONCURRENT) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        const i = rgWaiters.indexOf(waiter);
        if (i >= 0) rgWaiters.splice(i, 1);
        reject(new Error('aborted'));
      };
      const waiter = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      rgWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  rgActive++;
  try {
    return await fn();
  } finally {
    rgActive--;
    const next = rgWaiters.shift();
    if (next) next();
  }
}

export interface RgStreamResult {
  spawnFailed: boolean;
  timedOut: boolean;
  stopped: boolean;
}

/** 流式 rg 裸行：逐行回调，返回 true 提前停枪（JSON/文本输出两种用法共用）。 */
function rgLines(
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal; onLine: (line: string) => boolean | void },
): Promise<RgStreamResult> {
  return withRgSlot(opts.signal, () =>
    new Promise<RgStreamResult>((resolve) => {
      if (opts.signal?.aborted) {
        resolve({ spawnFailed: false, timedOut: false, stopped: true });
        return;
      }
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(rgPath, args, { windowsHide: true });
      } catch {
        resolve({ spawnFailed: true, timedOut: false, stopped: false });
        return;
      }
      let buf = '';
      let settled = false;
      let timedOut = false;
      let stopped = false;
      let spawnFailed = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        try {
          child.kill();
        } catch {
          // 已退出
        }
        resolve({ spawnFailed, timedOut, stopped });
      };
      const onAbort = (): void => {
        stopped = true;
        finish();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        finish();
      }, opts.timeoutMs);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', () => {
        spawnFailed = true;
        finish();
      });
      child.stdout?.on('data', (d: Buffer) => {
        buf += d.toString('utf8');
        let at: number;
        while ((at = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, at);
          buf = buf.slice(at + 1);
          const stop = opts.onLine(line);
          if (stop === true) {
            stopped = true;
            finish();
            return;
          }
        }
      });
      child.on('close', (code) => {
        if (code !== 0 && code !== 1) spawnFailed = true;
        finish();
      });
    }),
  ).catch(() => ({ spawnFailed: false, timedOut: false, stopped: true }));
}

/** 流式 rg：`--json` 逐行回调，命中即处理；回调返回 true 提前停枪。 */
export function rgStream(
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal; onMatch: (raw: string) => boolean | void },
): Promise<RgStreamResult> {
  return rgLines(args, {
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    onLine: (line) => {
      if (!line.includes('"type":"match"')) return;
      return opts.onMatch(line);
    },
  });
}

/** 命中窗口截取（命中点前后各 MESSAGE_CONTEXT_CHARS 字符，首次命中为准）。 */
function clipWindow(text: string, at: number, matchLen: number): { text: string; offset: number; clipped: boolean } {
  const start = Math.max(0, at - MESSAGE_CONTEXT_CHARS);
  const end = Math.min(text.length, at + matchLen + MESSAGE_CONTEXT_CHARS);
  return {
    text: text.slice(start, end).trimEnd(),
    offset: at - start,
    clipped: start > 0 || end < text.length,
  };
}

interface TranscriptLoc {
  sessionId: string;
  projectId: number;
  harness: Harness | null;
}

/** rg 文本输出一行 `path:line:text` → 聊天记录命中；只认 user/assistant 对白正文。 */
function hitFromPlainRgLine(
  byPath: Map<string, TranscriptLoc>,
  raw: string,
  terms: readonly string[],
  excludes: readonly string[],
): SearchMessageHit | null {
  const m = /^(.+?):(\d+):(.*)$/s.exec(raw);
  if (!m) return null;
  const file = m[1]!;
  const lineNo = Number(m[2]);
  const rawLine = m[3]!;
  if (!rawLine.trim()) return null;
  const loc = byPath.get(normPath(file));
  const probe = loc?.harness ? transcriptProbeFor(loc.harness) : null;
  const text = probe?.conversationTextOfLine ? probe.conversationTextOfLine(rawLine) : rawLine;
  if (!text || !text.trim()) return null;
  if (!linePasses(text, terms, excludes)) return null;
  return {
    hitId: `transcript:${normPath(file)}:${lineNo}`,
    eventId: -1,
    sessionId: loc?.sessionId ?? null,
    projectId: loc?.projectId ?? -1,
    harness: loc?.harness ?? null,
    eventType: 'transcript',
    at: '',
    ...windowOf({ text }, terms),
  };
}

/** 会话名路：标题 LIKE 的 JS 版（多词 AND + 排除），按匹配质量再按活跃倒序。 */
export async function runSessionsGroup(
  ctx: SearchContext,
  sink: GroupSink<SearchSessionHit>,
  limit: number,
): Promise<void> {
  const { parsed, projectFilter, sessionFilter } = ctx;
  const main = parsed.text.toLowerCase();
  const rows = ctx.deps.hookSessions.listAllForSearch();
  const matched = rows.filter((s) => {
    if (!s.title || !linePasses(s.title, parsed.terms, parsed.excludes)) return false;
    if (projectFilter && (s.projectId == null || !projectFilter.has(s.projectId))) return false;
    if (sessionFilter && !sessionFilter.has(s.sessionId)) return false;
    return true;
  });
  const quality = (title: string): number => {
    const t = title.toLowerCase();
    if (t === main) return 3;
    if (t.startsWith(main)) return 2;
    return 1;
  };
  matched.sort(
    (a, b) =>
      quality(b.title!) - quality(a.title!) ||
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      a.sessionId.localeCompare(b.sessionId),
  );
  sink.setTotal(matched.length);
  let pushed = 0;
  for (const s of matched) {
    if (pushed >= limit) break;
    if (!sink.push({ sessionId: s.sessionId, projectId: s.projectId, title: s.title })) break;
    pushed++;
  }
  sink.finish();
}

/** 聊天记录路：转录 rg 流式扫 + 不可用时 SQL 兜底（过滤下推）。 */
export async function runMessagesGroup(
  ctx: SearchContext,
  sink: GroupSink<SearchMessageHit>,
  limit: number,
): Promise<void> {
  const { deps, parsed, projectFilter, sessionFilter } = ctx;
  const paths = new Map<string, { sessionId: string; path: string }>();
  const seed = (transcriptPath: string, sessionId: string): void => {
    if (sessionFilter && !sessionFilter.has(sessionId)) return;
    const key = normPath(transcriptPath);
    if (paths.has(key)) return;
    paths.set(key, { sessionId, path: transcriptPath });
  };
  for (const { sessionId, path: transcriptPath } of deps.hookEvents.recentTranscriptPaths()) {
    seed(transcriptPath, sessionId);
  }
  for (const [sessionId, transcriptPath] of deps.sessionProbe?.knownTranscripts() ?? []) {
    seed(transcriptPath, sessionId);
  }
  if (paths.size === 0) {
    await runMessagesSqlFallback(ctx, sink, limit);
    return;
  }
  const sessionIds = [...new Set([...paths.values()].map((x) => x.sessionId))];
  const sessionRows = deps.hookSessions.getBySessionIds(sessionIds);
  const sources = deps.hookEvents.latestSourcesBySessionIds(sessionIds);
  const byPath = new Map<string, TranscriptLoc>();
  const groups = new Map<string, string[]>();
  for (const [key, { sessionId, path: transcriptPath }] of paths) {
    const row = sessionRows.get(sessionId);
    const projectId = row?.projectId ?? -1;
    if (projectFilter && !projectFilter.has(projectId)) continue;
    if (!projectInScope(projectId)) continue;
    const source = sources.get(sessionId);
    const harness = source && isHarness(source) ? source : null;
    byPath.set(key, { sessionId, projectId, harness });
    const filter = (harness ? transcriptProbeFor(harness)?.conversationLineFilter?.() : undefined) ?? '';
    const bucket = groups.get(filter);
    if (bucket) bucket.push(transcriptPath);
    else groups.set(filter, [transcriptPath]);
  }
  if (byPath.size === 0) {
    await runMessagesSqlFallback(ctx, sink, limit);
    return;
  }
  const terms = parsed.terms;
  let pushed = 0;
  let truncated = false;
  let failed = false;
  outer: for (const [filter, files] of groups) {
    const pattern = messagesPattern(terms, parsed.excludes, filter);
    for (let i = 0; i < files.length && pushed < limit; i += RG_BATCH) {
      if (sink.signal.aborted) break outer;
      const batch = files.slice(i, i + RG_BATCH);
      const res = await rgLines(
        [
          '-P',
          '-Hn',
          '--no-heading',
          '--color',
          'never',
          '-i',
          '--max-count',
          String(RG_MESSAGE_MAX_COUNT),
          '-e',
          pattern,
          ...batch,
        ],
        {
          timeoutMs: RG_TIMEOUT_MS,
          signal: sink.signal,
          onLine: (line) => {
            const hit = hitFromPlainRgLine(byPath, line, terms, parsed.excludes);
            if (!hit) return false;
            if (pushed >= limit) return true;
            if (!sink.push(hit)) return true;
            pushed++;
            return pushed >= limit;
          },
        },
      );
      if (res.spawnFailed) {
        failed = pushed === 0;
        truncated = !failed;
        break outer;
      }
      if (res.timedOut) {
        truncated = true;
        break outer;
      }
      if (res.stopped) break outer;
    }
  }
  if (failed) {
    await runMessagesSqlFallback(ctx, sink, limit);
    return;
  }
  sink.finish({ truncated });
}

function pcreQuoted(s: string): string {
  return `\\Q${s.replaceAll('\\E', '\\E\\\\E\\Q')}\\E`;
}

/** rg -P 模式：词项 AND + 排除 + 对话行预筛（全在零宽正回顾里，锚在行首）。 */
function messagesPattern(
  terms: readonly string[],
  excludes: readonly string[],
  filter: string,
): string {
  const look = [
    ...terms.map((t) => `(?=.*${pcreQuoted(t)})`),
    ...excludes.map((x) => `(?!.*${pcreQuoted(x)})`),
  ].join('');
  return `^${look}${filter}`;
}

function windowOf(hit: { text: string }, terms: readonly string[]): { text: string; offset: number; clipped: boolean } {
  const lower = hit.text.toLowerCase();
  let at = -1;
  let len = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (at < 0 || idx < at)) {
      at = idx;
      len = term.length;
    }
  }
  if (at < 0 || hit.text.length <= MESSAGE_CONTEXT_CHARS * 2) {
    return { text: hit.text, offset: Math.max(at, 0), clipped: false };
  }
  const start = Math.max(0, at - MESSAGE_CONTEXT_CHARS);
  const end = Math.min(hit.text.length, at + len + MESSAGE_CONTEXT_CHARS);
  return { text: hit.text.slice(start, end), offset: at - start, clipped: start > 0 || end < hit.text.length };
}

async function runMessagesSqlFallback(
  ctx: SearchContext,
  sink: GroupSink<SearchMessageHit>,
  limit: number,
): Promise<void> {
  const { deps, parsed, projectFilter, sessionFilter } = ctx;
  const rows = deps.hookEvents
    .searchConversationTextsPaged({
      terms: parsed.terms,
      excludes: parsed.excludes,
      projectIds: projectFilter,
      sessionIds: sessionFilter,
      limit: limit + 1,
    })
    .filter((h) => linePasses(h.text, parsed.terms, parsed.excludes));
  const truncated = rows.length > limit;
  let pushed = 0;
  for (const h of rows) {
    if (pushed >= limit) break;
    const hit: SearchMessageHit = {
      hitId: `event:${h.eventId}`,
      eventId: h.eventId,
      sessionId: h.sessionId,
      projectId: h.projectId,
      harness: isHarness(h.source) ? h.source : null,
      eventType: h.eventType,
      at: h.at,
      ...windowOf(h, parsed.terms),
    };
    if (!sink.push(hit)) break;
    pushed++;
  }
  sink.finish({ truncated });
}

/** 文件名路：跨项目索引窥视 + 匹配 + 全局按质量合并。 */
export async function runFilesGroup(
  ctx: SearchContext,
  sink: GroupSink<SearchFileHit>,
  opts: { limit: number; perProjectLimit: number },
): Promise<void> {
  const { parsed, allowedProjects } = ctx;
  const main = parsed.text;
  const perProject = await Promise.all(
    allowedProjects.map(async (p) => {
      let index: FileIndex;
      try {
        index = await searchIndexFor(p.id, p.path, { maxStaleMs: FILE_INDEX_MAX_STALE_MS });
      } catch {
        return { projectId: p.id, skipped: true, hits: [] as SearchFileHit[], total: 0, capped: false, truncated: false };
      }
      const res = await matchPaths(index, main, opts.perProjectLimit, '');
      const hits: SearchFileHit[] = res.hits
        .filter((h) => linePasses(h.path, parsed.terms, parsed.excludes))
        .map((h) => ({
          projectId: p.id,
          path: h.path,
          kind: h.kind,
          ranges: h.ranges,
          rank: h.rank,
        }));
      return {
        projectId: p.id,
        skipped: false,
        hits,
        total: res.total,
        capped: res.capped,
        truncated: index.truncated === true,
      };
    }),
  );
  const skippedProjects = perProject.filter((x) => x.skipped).length;
  sink.setSkippedProjects(skippedProjects);
  const known = perProject.filter((x) => !x.skipped);
  sink.setTotal(known.reduce((n, x) => n + x.total, 0));
  const anyCapped = known.some((x) => x.capped || x.truncated);
  const merged = known
    .flatMap((x) => x.hits)
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        a.path.length - b.path.length ||
        a.path.localeCompare(b.path) ||
        a.projectId - b.projectId,
    );
  let pushed = 0;
  for (const h of merged) {
    if (pushed >= opts.limit) break;
    if (!sink.push(h)) break;
    pushed++;
  }
  sink.finish({ truncated: anyCapped });
}

interface RgMatch {
  data: {
    path: { text: string };
    line_number: number;
    lines: { text: string };
    submatches: Array<{ match: { text: string }; start: number; end: number }>;
  };
}

function hitFromContentRgLine(
  root: string,
  projectId: number,
  raw: string,
  terms: readonly string[],
  excludes: readonly string[],
): SearchContentHit | null {
  let m: RgMatch;
  try {
    m = JSON.parse(raw) as RgMatch;
  } catch {
    return null;
  }
  const d = m.data;
  const file = d?.path?.text;
  const text = d?.lines?.text ?? '';
  if (!file || !text.trim()) return null;
  if (!linePasses(text, terms, excludes)) return null;
  const first = d?.submatches?.[0];
  const at = first ? first.start : 0;
  const win = clipWindow(text, at, first ? first.match.text.length : 0);
  const rel = path.relative(root, file).replaceAll('\\', '/');
  const line = d.line_number ?? 0;
  return {
    hitId: `content:${projectId}:${rel}:${line}`,
    projectId,
    path: rel,
    line,
    ...win,
  };
}

/** 文件内容路：有界项目池并发 rg，逐项目限时、超时只标 truncated 不拖全局。 */
export async function runContentGroup(
  ctx: SearchContext,
  sink: GroupSink<SearchContentHit>,
  opts: { limit: number; perProjectLimit: number },
): Promise<void> {
  const { parsed, allowedProjects } = ctx;
  if (parsed.terms.length === 0) {
    sink.finish();
    return;
  }
  const argvTerms = parsed.terms.flatMap((t) => ['-e', t]);
  const glob = `!{${CONTENT_EXCLUDE_GLOBS.map((g) => g.slice(1)).join(',')}}`;
  const state = { pushed: 0, truncated: false, stopped: false };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!sink.signal.aborted && !state.stopped && state.pushed < opts.limit) {
      const idx = next++;
      if (idx >= allowedProjects.length) return;
      const p = allowedProjects[idx]!;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(p.path);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      let local = 0;
      const res = await rgStream(
        ['--json', '-i', '--max-count', String(RG_MAX_COUNT), '--glob', glob, ...argvTerms, p.path],
        {
          timeoutMs: RG_CONTENT_TIMEOUT_MS,
          signal: sink.signal,
          onMatch: (raw) => {
            if (state.stopped || state.pushed >= opts.limit || local >= opts.perProjectLimit) return true;
            const hit = hitFromContentRgLine(p.path, p.id, raw, parsed.terms, parsed.excludes);
            if (!hit) return false;
            if (!sink.push(hit)) {
              state.stopped = true;
              return true;
            }
            local++;
            state.pushed++;
            return state.pushed >= opts.limit || local >= opts.perProjectLimit;
          },
        },
      );
      if (res.spawnFailed || res.timedOut) state.truncated = true;
    }
  };
  const workers = Array.from(
    { length: Math.min(CONTENT_PROJECT_CONCURRENCY, allowedProjects.length) },
    () => worker(),
  );
  await Promise.all(workers);
  sink.finish({ truncated: state.truncated });
}
