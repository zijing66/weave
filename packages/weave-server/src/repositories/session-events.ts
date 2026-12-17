import {
  HARNESS_COMPACTION,
  HARNESS_LIFECYCLE,
  HARNESS_TOOL_EVENTS,
} from '@weavecode/core';

/**
 * 「失败收尾」的 SQL 判据：各 harness 的 closeFailed 并集（claude = StopFailure）。
 * lastTurnFailed 的比较键——失败收尾之后有开轮/工具事件或更新的正常收尾即不算。
 */
export function failCloseSql(alias: string): string {
  const types = new Set<string>();
  for (const l of Object.values(HARNESS_LIFECYCLE)) {
    for (const t of l.closeFailed) types.add(t);
  }
  const list = [...types].map((t) => `'${t}'`).join(',');
  return `${alias}.event_type IN (${list})`;
}

/**
 * 「回合收尾」的 SQL 判据（`alias` = hook_events 的别名）：各 harness 的 close
 * （Stop/StopFailure）∪ 会话起落标记（SessionStart/SessionEnd）。**起落标记算收尾**
 * 是因为终端异常退出时宿主不会补发 Stop，会话 resume 起来只留一笔 SessionStart——
 * 不认它，turnOpen 就永远挂着，列表一直显「运行中」。**压缩收尾的那笔 SessionStart
 * 是回合中途发生的**（HARNESS_COMPACTION），必须排除。事件名一律取表，不散写。
 */
export function turnCloseSql(alias: string): string {
  const types = new Set<string>();
  for (const l of Object.values(HARNESS_LIFECYCLE)) {
    for (const t of l.close) types.add(t);
    for (const t of l.sessionMarkers) types.add(t);
    if (l.sessionExit) types.add(l.sessionExit);
  }
  const list = [...types].map((t) => `'${t}'`).join(',');
  const compactEnd = Object.values(HARNESS_COMPACTION)
    .filter((c) => c.end && c.endSource)
    .map(
      (c) =>
        `(${alias}.event_type = '${c.end}' AND COALESCE(json_extract(${alias}.payload, '$.raw.source'), '') = '${c.endSource}')`,
    )
    .join(' OR ');
  return `${alias}.event_type IN (${list})${compactEnd ? ` AND NOT (${compactEnd})` : ''}`;
}

/**
 * 「回合开轮」的 SQL 判据（HARNESS_LIFECYCLE.open 并集）：排除 task-notification
 * 载荷的 UPS——后台任务完成通知以 UserPromptSubmit 形态在 Stop 之后到达，对话面
 * 同判据跳过它们（conversationOf 不当真回合），这里不排除就会把已收尾的回合重新
 * 判开，「生成中」挂在早已停止的会话上。
 */
export function turnUpsSql(alias: string): string {
  const types = new Set<string>();
  for (const l of Object.values(HARNESS_LIFECYCLE)) types.add(l.open);
  const list = [...types].map((t) => `'${t}'`).join(',');
  return `${alias}.event_type IN (${list}) AND COALESCE(json_extract(${alias}.payload, '$.raw.prompt'), '') NOT LIKE '<task-notification>%'`;
}

/**
 * 「回合在跑」的正面信号（HARNESS_TOOL_EVENTS 并集 ∪ 各 harness 的 `turnStart`）：
 * 最后收尾之后仍有 = 回合实际还开着。工具事件补的是 claude 出队开跑的新回合
 * 不再发第二条 UPS（见 HARNESS_TOOL_EVENTS 注）；`turnStart` 补的是 `open` 不由
 * 宿主即时发出的 harness——agy 的 UserPromptSubmit 由兜底源轮询合成，到账早于
 * 算收尾的 SessionStart，只认 `open` 首个回合整轮判「已收尾」。事件名一律取表，不散写。
 */
export function turnActivitySql(alias: string): string {
  const types = new Set<string>();
  for (const list of Object.values(HARNESS_TOOL_EVENTS)) {
    for (const t of list) types.add(t);
  }
  for (const l of Object.values(HARNESS_LIFECYCLE)) {
    for (const t of l.turnStart) types.add(t);
  }
  const list = [...types].map((t) => `'${t}'`).join(',');
  return `${alias}.event_type IN (${list})`;
}

/**
 * 「对话消息」的事件类型与载荷判据（与 web conversationOf 同口径）：开轮（非空
 * prompt 且非 task-notification）、闭轮（非空 last_assistant_message）、压缩收尾笔。
 * `repliesOnly` = 只取助手侧（闭轮 + 压缩收尾）：会话卡「有更新」与未读数只算
 * 助手回复——用户开轮气泡当前有投递状态（排队中/发送中/已发出），计进来会让青色
 * 「有更新」盖掉它应当显示的状态。
 */
export function conversationEventSpecs(
  repliesOnly = false,
): Array<{ type: string; cond: (alias: string) => string }> {
  const specs: Array<{ type: string; cond: (alias: string) => string }> = [];
  const prompt = (a: string): string =>
    `COALESCE(json_extract(${a}.payload, '$.raw.prompt'), '') != '' AND COALESCE(json_extract(${a}.payload, '$.raw.prompt'), '') NOT LIKE '<task-notification>%'`;
  const summary = (a: string): string =>
    `COALESCE(json_extract(${a}.payload, '$.raw.last_assistant_message'), '') != ''`;
  const openTypes = new Set<string>();
  const closeTypes = new Set<string>();
  for (const l of Object.values(HARNESS_LIFECYCLE)) {
    openTypes.add(l.open);
    for (const t of l.close) closeTypes.add(t);
  }
  if (!repliesOnly) for (const t of openTypes) specs.push({ type: t, cond: prompt });
  for (const t of closeTypes) specs.push({ type: t, cond: summary });
  for (const c of Object.values(HARNESS_COMPACTION)) {
    if (c.end && c.endSource) {
      specs.push({
        type: c.end,
        cond: (a) => `COALESCE(json_extract(${a}.payload, '$.raw.source'), '') = '${c.endSource}'`,
      });
    }
  }
  return specs;
}

/**
 * 「最新一条助手侧对话消息」的 SQL（判据见 conversationEventSpecs(true)）。按事件
 * 类型各取最新一条再取最大——单条 OR 谓词的 MAX(id) 用不上 (session_id, event_type, id)
 * 索引，会扫该会话全部事件（实测 9.4 万条 54ms）；分类型 ORDER BY id DESC LIMIT 1
 * 走索引倒扫，命中即停。0 = 没有对话消息。
 */
export function lastMessageEventSql(): string {
  const parts = conversationEventSpecs(true).map(({ type, cond }, n) => {
    const a = `lm${n}`;
    return `COALESCE((SELECT ${a}.id FROM hook_events ${a} WHERE ${a}.session_id = s.session_id AND ${a}.event_type = '${type}' AND ${cond(a)} ORDER BY ${a}.id DESC LIMIT 1), 0)`;
  });
  return `MAX(${parts.join(', ')})`;
}

/** 回合开合用到的事件 id（列表行与单会话同一组）。 */
export interface TurnSignalIds {
  lastUps?: number | null;
  lastClose?: number | null;
  lastActivity?: number | null;
}

/** 回合开合（列表行与单会话同一判据）：开轮事件或「回合在跑」的信号晚于最后一次收尾。 */
export function isTurnOpen(ids: TurnSignalIds): boolean {
  const close = ids.lastClose == null ? null : Number(ids.lastClose);
  const afterClose = (id: number | null | undefined): boolean =>
    id != null && (close == null || Number(id) > close);
  return afterClose(ids.lastUps) || afterClose(ids.lastActivity);
}
