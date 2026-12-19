import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';
import { isHarness, type Harness } from '@weavecode/core';
import type { WeaveServerDeps } from '../server.js';
import type { ParsedQuery } from '../search-query.js';

/** 聊天命中的展示窗口：命中点前后各留这么多字符（正文可能几千字，只给看得到的）。 */
export const MESSAGE_CONTEXT_CHARS = 80;

export const LIMIT_MESSAGES = 12;
export const LIMIT_CONTENT_TOTAL = 12;
const LIMIT_CONTENT_PER_PROJECT = 4;

/** rg 单文件命中上限与两档单枪超时（转录普遍 100MB+，实测 178MB 亚秒级；项目
 *  目录内容扫逐项目限时，慢项目不拖其他项目）。 */
const RG_MAX_COUNT = 3;
const RG_TIMEOUT_MS = 8_000;
const RG_CONTENT_TIMEOUT_MS = 3_000;
/** 单枪 argv 里的文件数上限（Windows 命令行 ~32k 字符，路径各百来字，256 稳妥）。 */
const RG_BATCH = 256;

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

/** transcriptSearch / contentSearch 依赖切片。 */
export type SearchDeps = Pick<WeaveServerDeps, 'sessionProbe'> & {
  hookEvents: NonNullable<WeaveServerDeps['hookEvents']>;
  hookSessions: NonNullable<WeaveServerDeps['hookSessions']>;
};

export interface SearchMessageHit {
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

/** 一条文件内容命中（rg 直扫项目目录；path 相对项目根、正斜杠）。 */
export interface SearchContentHit {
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

/**
 * 聊天转录路：`@vscode/ripgrep` 直扫已知转录路径集（完整原文，SQL LIKE 只搜得
 * 到 capFields 裁后的 4KB 残文）。清单 = 探针内存账 ∪ 库里最近登记的（daemon
 * 重启后内存账空，靠库账兜）；路径都是 hook 旁路上报的，非用户输入；分批防
 * argv 超限。多词 = rg OR 收候选 + JS 逐行 AND（rg 多 -e 是 OR，正则层做不了
 * AND）。session/project 过滤在 seed 阶段做（不属过滤集的文件不进 rg）。
 * null = rg 不可用（回落 SQL）。
 */
export async function transcriptSearch(
  deps: SearchDeps,
  parsed: ParsedQuery,
  sessionIds: Set<string> | null,
  projectIds: Set<number> | null,
): Promise<SearchMessageHit[] | null> {
  const byPath = new Map<string, { sessionId: string; projectId: number; harness: Harness | null }>();
  const seed = (transcriptPath: string, sessionId: string): void => {
    const key = normPath(transcriptPath);
    if (byPath.has(key)) return;
    if (sessionIds && !sessionIds.has(sessionId)) return;
    const session = deps.hookSessions.getBySessionId(sessionId);
    const projectId = session?.projectId ?? -1;
    if (projectIds && !projectIds.has(projectId)) return;
    const latest = deps.hookEvents.listBySession(sessionId, 1)[0];
    const harness = latest && isHarness(latest.source) ? latest.source : null;
    byPath.set(key, { sessionId, projectId, harness });
  };
  for (const { sessionId, path: transcriptPath } of deps.hookEvents.recentTranscriptPaths()) {
    seed(transcriptPath, sessionId);
  }
  for (const [sessionId, transcriptPath] of deps.sessionProbe?.knownTranscripts() ?? []) {
    seed(transcriptPath, sessionId);
  }
  if (byPath.size === 0) return null;
  const files = [...byPath.keys()];
  const terms = parsed.terms;
  const argvTerms = terms.flatMap((t) => ['-e', t]);
  const hits: SearchMessageHit[] = [];
  for (let i = 0; i < files.length && hits.length < LIMIT_MESSAGES; i += RG_BATCH) {
    const out = await rgOnce(
      ['--json', '-i', '--max-count', String(RG_MAX_COUNT), ...argvTerms, ...files.slice(i, i + RG_BATCH)],
      RG_TIMEOUT_MS,
    ).catch(() => null);
    if (out === null) return null; // rg 不可用：整路回落（不做半路混源）
    for (const line of out) {
      const hit = hitFromRgLine(byPath, line, terms);
      if (hit && linePasses(hit.text, terms, parsed.excludes)) hits.push(hit);
      if (hits.length >= LIMIT_MESSAGES) break;
    }
  }
  return hits;
}

/** 路径归一（分隔符 + 大小写）——hook 上报反斜杠、rg 输出正斜杠，同文件两副面孔。 */
function normPath(p: string): string {
  return p.replaceAll('\\', '/').toLowerCase();
}

/** 一枪 rg：`--json` 流式取匹配行。失败（spawn 错/超时/退出码 >1）→ null。 */
function rgOnce(args: string[], timeoutMs: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    const child = spawn(rgPath, args, { windowsHide: true });
    let buf = '';
    const lines: string[] = [];
    const done = (v: string[] | null): void => {
      child.removeAllListeners();
      clearTimeout(timer);
      try { child.kill(); } catch { /* 已退出 */ }
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let at: number;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        if (line.includes('"type":"match"')) lines.push(line);
      }
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 || code === 1 ? lines : null));
  });
}

interface RgMatch {
  data: {
    path: { text: string };
    line_number: number;
    lines: { text: string };
    submatches: Array<{ match: { text: string }; start: number; end: number }>;
  };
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

/** 一行 rg --json 输出 → 命中（文件清单账反查会话定位；正文裁窗口）。
 *  多词 AND：terms 非单词时逐行 JS 复核（rg OR 只收候选）。 */
function hitFromRgLine(
  byPath: Map<string, { sessionId: string; projectId: number; harness: Harness | null }>,
  raw: string,
  terms: readonly string[] = [],
): SearchMessageHit | null {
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
  // 转录行是整行 JSONL——命中窗口取 submatch 前后各一段，别把整行（可能几 MB）给前端
  const first = d?.submatches?.[0];
  const at = first ? first.start : 0;
  const win = clipWindow(text, at, first ? first.match.text.length : 0);
  if (terms.length > 1 && !linePasses(text, terms, [])) return null;
  const loc = byPath.get(normPath(file));
  return {
    eventId: -1,
    sessionId: loc?.sessionId ?? null,
    projectId: loc?.projectId ?? -1,
    harness: loc?.harness ?? null,
    eventType: 'transcript',
    at: '',
    ...win,
  };
}

/** 项目内容扫单项目命中上限内的一枪 rg。失败/超时/目录缺席 → 空。 */
async function contentSearchProject(
  root: string,
  projectId: number,
  terms: readonly string[],
  excludes: readonly string[],
): Promise<SearchContentHit[]> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];
  const argvTerms = terms.flatMap((t) => ['-e', t]);
  const out = await rgOnce(
    [
      '--json',
      '-i',
      '--max-count',
      String(RG_MAX_COUNT),
      '--glob',
      `!{${CONTENT_EXCLUDE_GLOBS.map((g) => g.slice(1)).join(',')}}`,
      ...argvTerms,
      root,
    ],
    RG_CONTENT_TIMEOUT_MS,
  ).catch(() => null);
  if (out === null) return [];
  const hits: SearchContentHit[] = [];
  for (const raw of out) {
    let m: RgMatch;
    try {
      m = JSON.parse(raw) as RgMatch;
    } catch {
      continue;
    }
    const d = m.data;
    const file = d?.path?.text;
    const text = d?.lines?.text ?? '';
    if (!file || !text.trim()) continue;
    if (terms.length > 1 && !linePasses(text, terms, [])) continue;
    const first = d?.submatches?.[0];
    const at = first ? first.start : 0;
    const win = clipWindow(text, at, first ? first.match.text.length : 0);
    if (!linePasses(win.text, terms, excludes)) continue;
    hits.push({
      projectId,
      path: path.relative(root, file).replaceAll('\\', '/'),
      line: d.line_number ?? 0,
      ...win,
    });
    if (hits.length >= LIMIT_CONTENT_PER_PROJECT) break;
  }
  return hits;
}

/** 文件内容路：逐项目 rg 扫项目根（排除口径与文件浏览器 SKIP_DIRS 同清单）。
 *  并发全开（项目数几十级），总量早停。 */
export async function contentSearch(
  projects: Array<{ id: number; path: string }>,
  terms: readonly string[],
  excludes: readonly string[],
): Promise<SearchContentHit[]> {
  if (terms.length === 0) return [];
  const perProject = await Promise.all(
    projects.map((p) => contentSearchProject(p.path, p.id, terms, excludes)),
  );
  return perProject.flat().slice(0, LIMIT_CONTENT_TOTAL);
}
