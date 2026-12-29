import type { Harness } from '@weavecode/core';
import type { CommandExecution } from '@weavecode/harness';
import type { WeaveServerDeps } from '../../server.js';
import type { HookEventRow, ToolEchoBound } from '../../../repositories/hook-events.js';
import { importPromptImagesOnce, needsImageImport } from '../../prompt-images.js';
import { blockingPromptFor, commandsSurfaceFor } from '../../../surfaces.js';

/** 作答回显扫描窗口（最近阻塞工具事件条数）：问答低频，覆盖最近几轮足够。 */
export const ANSWER_SCAN_WINDOW = 2_000;

export interface AnswerEcho {
  eventId: number;
  index: number;
  at: string;
  question: string;
  answer: string;
}

export interface AnswerEchoQuery {
  before?: ToolEchoBound;
  after?: ToolEchoBound;
  limit: number;
  order: 'asc' | 'desc';
}

type AnswerSpec = NonNullable<ReturnType<typeof blockingPromptFor>>;

function parseAnswerRows(rows: readonly HookEventRow[], spec: AnswerSpec): AnswerEcho[] {
  const out: AnswerEcho[] = [];
  if (!spec.parseAnswers) return out;
  for (const row of rows) {
    let payload: { eventType?: unknown; toolName?: unknown; toolResponse?: unknown };
    try {
      payload = JSON.parse(row.payload) as typeof payload;
    } catch {
      continue;
    }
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
    parsed.forEach((a, index) => {
      out.push({ eventId: row.id, index, at: row.createdAt, ...a });
    });
  }
  return out;
}

/** 阻塞问答的作答回显（从 PostToolUse.toolResponse 解析；hook 域没有 UPS）。 */
export async function collectAnswerEchoes(
  deps: WeaveServerDeps,
  sessionId: string,
  src: Harness | null,
  query?: AnswerEchoQuery,
): Promise<AnswerEcho[]> {
  const spec = src ? blockingPromptFor(src) : null;
  if (!spec?.parseAnswers || (!deps.dbReads && !deps.hookEvents)) return [];
  if (query) {
    const opts = {
      sessionId,
      tools: spec.blockingTools,
      needle: null,
      ...(query.before ? { before: query.before } : {}),
      ...(query.after ? { after: query.after } : {}),
      limit: query.limit,
      order: query.order,
    };
    const rows = deps.dbReads
      ? await deps.dbReads.listByToolsInTime(opts)
      : deps.hookEvents!.listByToolsInTime(opts);
    return parseAnswerRows(rows, spec);
  }
  const rows = deps.dbReads
    ? await deps.dbReads.listByTools(sessionId, spec.blockingTools, null, ANSWER_SCAN_WINDOW)
    : deps.hookEvents!.listByTools(sessionId, spec.blockingTools, null, ANSWER_SCAN_WINDOW);
  return parseAnswerRows([...rows].reverse(), spec);
}

export type ConversationEventRow = HookEventRow & {
  images?: Array<{ id: string; name: string; mediaType: string; size: number; path: string }>;
};

/** 给对话事件挂上随附图（与 `/projects/:id/hooks` 同一份来源：event_images + 转录补采）。 */
export async function attachConversationImages(
  deps: WeaveServerDeps,
  sessionId: string,
  projectId: number,
  src: Harness | null,
  rows: HookEventRow[],
): Promise<ConversationEventRow[]> {
  let images = deps.uploads?.imagesBySession(sessionId);
  if (deps.uploads && needsImageImport(rows, images)) {
    const meta = deps.projects.getMeta(projectId) as { storage?: { images?: string | null } } | null;
    const imported = await importPromptImagesOnce(
      {
        hookEvents: deps.hookEvents,
        uploads: deps.uploads,
        sessionProbe: deps.sessionProbe,
        uploadDir: meta?.storage?.images ?? null,
      },
      sessionId,
      src,
    );
    if (imported) images = deps.uploads.imagesBySession(sessionId);
  }
  if (!images || images.size === 0) return rows;
  return rows.map((row) => {
    const attached = images.get(row.id);
    return attached?.length
      ? {
          ...row,
          images: attached.map((r) => ({
            id: r.id,
            name: r.name,
            mediaType: r.mediaType,
            size: r.size,
            path: deps.uploads!.pathOf(r),
          })),
        }
      : row;
  });
}

/** 内建命令执行返显（转录派生；hook 域没有命令事件）。 */
export async function collectCommandExecutions(
  deps: WeaveServerDeps,
  sessionId: string,
  src: Harness | null,
  opts?: { wait?: boolean },
): Promise<{ supported: boolean; executions: CommandExecution[] | null }> {
  const transcriptPath = deps.sessionProbe?.transcriptPathOf(sessionId) ?? null;
  const stored =
    src && deps.transcriptStore
      ? await deps.transcriptStore.commands(sessionId, src, transcriptPath, opts)
      : null;
  if (stored !== null) return { supported: true, executions: stored };
  const surface = src ? commandsSurfaceFor(src) : null;
  if (!surface) return { supported: false, executions: null };
  const executions = await surface.executions(transcriptPath);
  return { supported: executions !== null, executions };
}
