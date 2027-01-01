/**
 * codex 转录（rollout JSONL）里与「已中断」有关的唯一知识：用户按 ESC 打断这一轮
 * 后，codex 往 rollout 追一条 `event_msg` / `turn_aborted`（实测 0.163：
 * `{"timestamp":…,"type":"event_msg","payload":{"type":"turn_aborted",
 * "reason":"interrupted",…}}`）。与 claude 的 `[Request interrupted by user]`
 * 标记同职——「停没停」的文件证据；格式两套各写各的（claude 见
 * `claude/transcript.ts`），server 只读不解析。
 *
 * 模型 / 执行模式 / 推理档位 / 上下文窗口同样从 rollout 行取（`turn_context`、
 * `thread_settings_applied`、`task_started`、`token_count`）；每个函数只认自己
 * 那几行，不认识的行直接跳过。执行模式以 `turn_context` /
 * `thread_settings_applied` 的 `approval_policy` + `permission_profile` /
 * `active_permission_profile` 为准——hook 的 `permission_mode` 只按审批策略发
 * `default` / `bypassPermissions`，带不出沙箱档位。
 */

import type { TranscriptProbeSurface } from '../driver.js';
import { conversationTextOfLine } from './event-source.js';
import { usageOfLine } from './usage.js';

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

const nonEmptyStr = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

function parseLine(line: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

/** rollout 尾部文本里最后一条中断记录的时刻（ms）；没有/解析不出 → null。 */
export function codexInterruptMarkerAt(tail: string): number | null {
  let newest: number | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"turn_aborted"')) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue; // 尾部常常切在行中间——那半行不是标记
    }
    const entry = raw as {
      timestamp?: unknown;
      payload?: { type?: unknown };
    };
    if (entry?.payload?.type !== 'turn_aborted') continue;
    const at = Date.parse(String(entry.timestamp ?? ''));
    if (!Number.isFinite(at)) continue;
    if (newest === null || at > newest) newest = at;
  }
  return newest;
}

/** rollout 最后照会的模型名（turn_context / thread_settings_applied 优先，session_meta 兜底）。 */
export function codexModelAt(tail: string): string | null {
  let newest: string | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"model"')) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const payload = rec(entry.payload);
    let model: unknown;
    if (entry.type === 'turn_context') {
      model = payload.model ?? rec(rec(payload.collaboration_mode).settings).model;
    } else if (entry.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      const settings = rec(payload.thread_settings);
      model = settings.model ?? rec(rec(settings.collaboration_mode).settings).model;
    } else if (entry.type === 'session_meta') {
      model = rec(rec(payload.base_instructions).provenance).model ?? payload.model;
    } else {
      continue;
    }
    const name = nonEmptyStr(model);
    if (name) newest = name;
  }
  return newest;
}

function workspaceModeToken(approvalPolicy: string | null, reviewer: string | null): string {
  if (approvalPolicy === 'never') return 'workspace';
  if (reviewer === 'auto_review' || reviewer === 'guardian_subagent') return 'approve-for-me';
  return 'ask-for-approval';
}

function profileKind(
  profile: Record<string, unknown> | null,
  sandbox: string | null,
): 'read-only' | 'workspace' | 'full' | 'external' | null {
  if (sandbox === 'danger-full-access') return 'full';
  if (sandbox === 'read-only') return 'read-only';
  if (sandbox === 'workspace-write') return 'workspace';
  if (!profile) return null;
  const type = nonEmptyStr(profile['type']);
  if (type === 'disabled') return 'full';
  if (type === 'external') return 'external';
  if (type !== 'managed') return null;
  const fs = rec(profile['file_system']);
  const fsType = nonEmptyStr(fs['type']);
  if (fsType === 'unrestricted') return profile['network'] === 'enabled' ? 'full' : 'workspace';
  if (fsType === 'restricted') {
    const entries = Array.isArray(fs['entries']) ? fs['entries'] : [];
    return entries.some((entry) => rec(entry)['access'] === 'write') ? 'workspace' : 'read-only';
  }
  return null;
}

function codexPermissionToken(payload: Record<string, unknown>): string | null {
  const approvalPolicy = nonEmptyStr(payload['approval_policy']);
  const reviewer = nonEmptyStr(payload['approvals_reviewer']);
  const active = payload['active_permission_profile'];
  const activeId = nonEmptyStr(rec(active)['id']);
  const profile = payload['permission_profile'] && typeof payload['permission_profile'] === 'object'
    ? rec(payload['permission_profile'])
    : null;
  const sandbox = nonEmptyStr(rec(payload['sandbox_policy'])['type']);
  if (!approvalPolicy && !activeId && !profile && !sandbox) return null;
  if (activeId) {
    if (activeId === ':read-only') return 'read-only';
    if (activeId === ':workspace') return workspaceModeToken(approvalPolicy, reviewer);
    if (activeId === ':danger-full-access') return approvalPolicy === 'never' ? 'yolo' : 'full-access';
    if (activeId === ':approve-for-me') return 'approve-for-me';
    if (!activeId.startsWith(':')) return activeId;
  }
  const kind = profileKind(profile, sandbox);
  if (kind === 'full') return approvalPolicy === 'never' ? 'yolo' : 'full-access';
  if (kind === 'read-only') return 'read-only';
  if (kind === 'workspace') return workspaceModeToken(approvalPolicy, reviewer);
  if (kind === 'external') return 'custom';
  return null;
}

/** rollout 最后照会的执行模式（按 permission_profile + approval_policy 归类）。 */
export function codexModeAt(tail: string): string | null {
  let newest: string | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"turn_context"') && !line.includes('"thread_settings_applied"')) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const payload = rec(entry.payload);
    let facts: Record<string, unknown> | null = null;
    if (entry.type === 'turn_context') facts = payload;
    else if (entry.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      facts = rec(payload.thread_settings);
    }
    if (!facts) continue;
    const token = codexPermissionToken(facts);
    if (token) newest = token;
  }
  return newest;
}

/** hook permission_mode 只有审批策略两值：有转录档位就用转录（带沙箱），否则按审批策略给中性名。 */
export function resolveCodexMode(eventMode: string | null, transcriptMode: string | null): string | null {
  if (transcriptMode) return transcriptMode;
  if (eventMode === 'bypassPermissions') return 'no-approval';
  if (eventMode === 'default') return 'ask-for-approval';
  return eventMode;
}

/** rollout 最后照会的推理档位与时刻。 */
export function codexEffortAt(tail: string): { level: string; at: string | null } | null {
  let newest: { level: string; at: string | null } | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('reasoning_effort') && !line.includes('"effort"')) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const payload = rec(entry.payload);
    let level: unknown;
    if (entry.type === 'turn_context') {
      level =
        payload.effort ??
        payload.reasoning_effort ??
        rec(rec(payload.collaboration_mode).settings).reasoning_effort;
    } else if (entry.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      const settings = rec(payload.thread_settings);
      level =
        settings.reasoning_effort ??
        settings.effort ??
        rec(rec(settings.collaboration_mode).settings).reasoning_effort;
    } else {
      continue;
    }
    const value = nonEmptyStr(level);
    if (value) {
      newest = { level: value, at: typeof entry.timestamp === 'string' ? entry.timestamp : null };
    }
  }
  return newest;
}

/** rollout 最后一条 token_count 的上下文占用（last_token_usage.input + output）。 */
export function codexContextTokensAt(tail: string): number | null {
  let latest: number | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"token_count"')) continue;
    const turn = usageOfLine(line);
    if (turn && turn.contextTokens != null && turn.contextTokens > 0) latest = turn.contextTokens;
  }
  return latest;
}

/** rollout 最后照会的上下文窗口大小（token_count / task_started 的 model_context_window）。 */
export function codexContextWindowAt(tail: string): number | null {
  let latest: number | null = null;
  for (const line of tail.split('\n')) {
    if (!line.includes('"model_context_window"')) continue;
    const entry = parseLine(line);
    if (!entry) continue;
    const payload = rec(entry.payload);
    if (entry.type !== 'event_msg') continue;
    let value: unknown;
    if (payload.type === 'token_count') value = rec(payload.info).model_context_window;
    else if (payload.type === 'task_started') value = payload.model_context_window;
    else continue;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) latest = value;
  }
  return latest;
}

/** 转录探测面。 */
export const CODEX_TRANSCRIPT_PROBE: TranscriptProbeSurface = {
  harness: 'codex',
  interruptMarkerAt: codexInterruptMarkerAt,
  modelAt: codexModelAt,
  modeAt: codexModeAt,
  resolveMode: resolveCodexMode,
  effortAt: codexEffortAt,
  contextTokensAt: codexContextTokensAt,
  contextWindowAt: codexContextWindowAt,
  conversationTextOfLine,
  conversationLineFilter: () =>
    '(?=^.{0,500}?"type":"event_msg")(?=.*"(?:user_message|UserMessage|AgentMessage|agent_message)")',
};
