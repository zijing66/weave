import { HARNESS_EVENTS, HARNESS_SESSION_CONTROL, type Harness } from '@weavecode/core';
import { statSync as statFileSync, openSync as openFileSync, readSync, closeSync } from 'node:fs';
import type { EventSource } from '../driver.js';
import { capFields } from '../shared/json-cap.js';
import { narrationOfLine } from './narration.js';

/**
 * Antigravity 事件接入。**主源 = agy hooks**（`antigravity/capture.ts` 装
 * `~/.gemini/config/hooks.json`），**兜底 = 尾读 brain transcript JSONL**
 * （`antigravity/rollout.ts`）。
 *
 * agy 的 hook 载荷是 camelCase 自有形（`conversationId` / `transcriptPath` /
 * `lastUserInput`…），与 claude 不同构——不能像 codex 那样复用 claude 归一器，
 * 本文件独立归一，产出恒为规范事件名（`HARNESS_EVENTS.antigravity`）。
 */

/** 一条 transcript 行（`antigravity/rollout.ts` 的兜底源产出；实测 1.5.24 形状）。 */
export interface AgyTranscriptLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  model?: string;
  /** ERROR_MESSAGE 行的错文（API error / 网关超时…）。 */
  error?: string;
}

/** hook 上报体（结构对齐 server `hooks/types.ts` 的 HookReport；本包仅依赖 core，按结构自持）。 */
export interface AgyHookReport {
  source: Harness;
  eventType: string;
  sessionId?: string | null;
  cwd?: string;
  /** agy hook stdin 的原始 JSON。 */
  payload: string;
}

/** transcript 日志源产出的一条上报：行本体 + 边读边算的旁路事实。 */
export interface AgyReport {
  eventType: string;
  sessionId?: string;
  cwd?: string;
  payload: { line: AgyTranscriptLine; lastPlannerResponse?: string | null };
}

/** 归一化后的入库行（结构对齐 server `repositories/hook-events.ts` 的 HookEventInput）。 */
export interface AgyHookEventInput {
  projectId: number;
  source: Harness;
  eventType: string;
  sessionId?: string;
  payload: string;
}

/** agy hook 的 stdin 载荷（camelCase 实测形状；`Stop` 事件全字段，其余事件是子集）。 */
export interface AgyHookPayload {
  hookEventName?: string;
  conversationId?: string;
  rootConversationId?: string;
  cwd?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  workspacePaths?: string[];
  lastUserInput?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  modelName?: string;
  error?: string;
  toolCall?: { name?: string; args?: unknown; id?: string };
}

/**
 * hook 上报的归一。agy 的 Stop 载荷自带 `lastUserInput`（本轮用户输入）与
 * `terminationReason`；对话气泡正文载体 = `last_user_input`（user 侧）——agy 的
 * Stop 不带 assistant 最终消息（`last_assistant_message` 是 claude/codex 的键），
 * 收尾正文由 transcript 兜底路径的 `last_planner_response` 补。
 */
function hookInput(report: AgyHookReport, projectId: number): AgyHookEventInput {
  let payload: AgyHookPayload = {};
  try {
    payload = JSON.parse(report.payload) as AgyHookPayload;
  } catch {
    payload = {};
  }
  const canonical = report.eventType || payload.hookEventName || 'unknown';
  const raw: Record<string, unknown> = {};
  if (canonical === 'Stop') {
    raw.termination_reason = payload.terminationReason ?? null;
    raw.fully_idle = payload.fullyIdle ?? null;
    raw.last_user_input = payload.lastUserInput ?? null;
    raw.model = payload.modelName ?? null;
    // agy 的 Stop 载荷**不带**assistant 正文（claude/codex 原生带
    // last_assistant_message）——对话气泡的唯一文本载体在 transcript 的
    // PLANNER_RESPONSE 行。带路径就尾读一笔（normalize 跑在 inbox worker 线程，
    // 有界尾读毫秒级），兜底 Stop 照旧让位、同一事件不入库两份。
    const summary = tailPlannerResponseOf(payload.transcriptPath);
    if (summary) raw.last_assistant_message = summary;
    const error = payload.error;
    if (typeof error === 'string' && error) raw.error = error;
  } else if (canonical === 'ErrorMessage') {
    // hook 域无此事件（transcript-only）；保险起见同键归一，载荷缺 error = null。
    raw.error = typeof payload.error === 'string' ? payload.error : null;
  } else if (canonical === 'UserPromptSubmit') {
    raw.prompt = payload.lastUserInput ?? '';
  } else if (canonical === 'SessionStart') {
    raw.transcript_path = payload.transcriptPath ?? null;
    raw.model = payload.modelName ?? null;
  } else if (canonical === 'PreToolUse' || canonical === 'PostToolUse') {
    raw.tool_name = payload.toolCall?.name ?? null;
    raw.tool_id = payload.toolCall?.id ?? null;
  } else if (canonical === 'PreInvocation' || canonical === 'PostInvocation') {
    raw.model = payload.modelName ?? null;
  }
  const effort = agyEffortOfModelName(raw.model);
  if (effort) raw.effort = { level: effort };
  const normalized = {
    eventType: canonical,
    toolName: payload.toolCall?.name ?? null,
    toolInput: canonical === 'PostToolUse' ? capFields(payload.toolCall?.args) : null,
    toolResponse: null,
    cwd: report.cwd ?? payload.cwd ?? null,
    // 顶层 transcriptPath（claude 归一器同形）：SessionProbe 内存表与 db 兜底都读
    // 这个键——旁白/改动汇总/图片等全部转录面靠它拿路径，漏了整链拿 null。
    transcriptPath: payload.transcriptPath ?? null,
    // raw 只装标量 + 对话正文载体（prompt / last_user_input），与 claude 路径一致不裁：
    // 4KB 封顶会把挂在回复末尾的渲染块引用行截掉。
    raw,
  };
  return {
    projectId,
    source: 'antigravity',
    eventType: canonical,
    sessionId: report.sessionId ?? payload.conversationId ?? undefined,
    payload: JSON.stringify(normalized),
  };
}

/** transcript 兜底路径的归一：`USER_INPUT` → UserPromptSubmit、`PLANNER_RESPONSE` → Stop、
 *  `ERROR_MESSAGE` → ErrorMessage。 */
function transcriptInput(r: AgyReport, projectId: number): AgyHookEventInput {
  const line = r.payload?.line ?? {};
  const eventType = r.eventType || 'unknown';
  const raw: Record<string, unknown> = {};
  if (eventType === 'UserPromptSubmit') {
    // USER_INPUT 行被 agy 包了 <USER_REQUEST>/<ADDITIONAL_METADATA> 信封；剥出正文。
    raw.prompt = stripUserRequest(line.content) ?? '';
  } else if (eventType === 'Stop') {
    raw.last_assistant_message = r.payload?.lastPlannerResponse ?? null;
    raw.model = line.model ?? null;
    const effort = agyEffortOfModelName(line.model);
    if (effort) raw.effort = { level: effort };
  } else if (eventType === 'ErrorMessage') {
    raw.error = typeof line.error === 'string' ? line.error : null;
  } else if (eventType === 'SessionStart') {
    // 'transcript' 而非宿主照会：会话启动信号来自兜底源（同 codex 的 'rollout' 口径），
    // server 的模型闩只认宿主启动源，别把网关模型错标上去。
    raw.source = 'transcript';
  }
  if (line.step_index !== undefined) raw.seq = line.step_index;
  const normalized = {
    eventType,
    toolName: null,
    toolInput: null,
    toolResponse: null,
    cwd: r.cwd ?? null,
    raw,
  };
  return {
    projectId,
    source: 'antigravity',
    eventType,
    sessionId: r.sessionId,
    payload: JSON.stringify(normalized),
  };
}

/** `<USER_REQUEST>…</USER_REQUEST>` 信封里的正文；无信封原样返回，读不出 null。 */
export function stripUserRequest(content: unknown): string | null {
  if (typeof content !== 'string' || !content) return null;
  const m = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  return (m ? m[1] : content).trim() || null;
}

/**
 * agy 的档位事实嵌在模型 slug 尾段（`gemini-4-carbon-medium` / `gemini-3.1-pro-low`，
 * 另见 `-low-thinking` 变体形），不像 claude 那样带独立 `effort.level`——事件与
 * 转录（PLANNER_RESPONSE 行的 `model` 字段）全靠它照会。归一层析出成 claude
 * 同形键（`raw.effort.level`），server 管道（noteEffort / dbEffortResolver）零改动
 * 自然命中。词表从 core 表取不硬编码；slug 无档位后缀或后缀不在词表 = null（不猜）。
 */
export function agyEffortOfModelName(model: unknown): string | null {
  if (typeof model !== 'string' || !model) return null;
  for (const level of HARNESS_SESSION_CONTROL.antigravity.effortLevels) {
    if (model.endsWith(`-${level}`) || model.endsWith(`-${level}-thinking`)) return level;
  }
  return null;
}

/**
 * Stop 收尾正文：转录尾窗里**最后一段** PLANNER_RESPONSE（narration 同一文法）。
 * 只读尾部 256KB（单行上限的量级，整轮回复远够）；读不动/没有 = null（不猜）。
 * 同步读——normalize 在 inbox worker 线程跑，不在请求/事件路径上。
 */
const SUMMARY_TAIL_BYTES = 256 * 1024;

export function tailPlannerResponseOf(transcriptPath: unknown): string | null {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  let text: string;
  let start: number;
  try {
    const stat = statFileSync(transcriptPath);
    start = Math.max(0, stat.size - SUMMARY_TAIL_BYTES);
    const fd = openFileSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      const bytesRead = readSync(fd, buf, 0, buf.length, start);
      text = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  // 半行起点（尾窗切进行中）：剥掉首段不完整行再认
  const nl = text.indexOf('\n');
  if (start > 0 && nl >= 0) text = text.slice(nl + 1);
  let out: string | null = null;
  for (const line of text.split('\n')) {
    const seg = narrationOfLine(line);
    if (seg) out = seg.text;
  }
  return out;
}

export class AgyEventSource implements EventSource {
  readonly source = 'antigravity' as const;
  readonly events = HARNESS_EVENTS.antigravity;

  normalize(report: unknown, projectId: number): AgyHookEventInput {
    const r = (report ?? {}) as { payload?: unknown };
    if (typeof r.payload === 'string') return hookInput(r as AgyHookReport, projectId);
    return transcriptInput(r as AgyReport, projectId);
  }
}

/** 事件接入实例（driver events 槽消费；normalize 无状态，单例安全）。 */
export const ANTIGRAVITY_EVENT_SOURCE = new AgyEventSource();
