import type { DatabaseSync } from 'node:sqlite';
import {
  HARNESS_COMPACTION,
  HARNESS_LIFECYCLE,
  HARNESS_TOOL_EVENTS,
  isHarness,
  type Harness,
} from '@weavecode/core';
import { readDaemonSettingsSync, DEFAULT_SESSION_IDLE_DAYS } from '../daemon/settings.js';
import { projectInScope, scopeProjectsFilter } from '../daemon/caller-scope.js';

export interface SessionRow {
  sessionId: string;
  projectId: number | null;
  /** 已生效的自定义标题（hook sessionTitle / dashboard 改名落地后）。 */
  title: string | null;
  /** dashboard 改名待生效：下次 SessionStart(resume)/UserPromptSubmit 时经 hook 下发。 */
  pendingTitle: string | null;
  lastSeenAt: string;
  createdAt: string;
  /** 该会话的 hook 事件数（listWithCounts 查询填充；其他查询为 undefined）。 */
  eventCount?: number;
  /** 会话归属 harness = 最新一条 hook 事件的 source（listWithCounts 查询填充）。 */
  harness?: Harness | null;
  /** 外发通知通道选择：NULL = 继承项目，[] = 不发外发通道，[id…] = 只发这些。 */
  notifyChannelIds: string[] | null;
  /** 应用通道目标群覆盖（channelId→群 id）：缺键 = 继承项目。 */
  notifyTargets: Record<string, string> | null;
  /** 回合开合的服务端基线：最后一条 UserPromptSubmit 晚于最后一条回合收尾事件
   *  （Stop/StopFailure/SessionEnd，以及非压缩的 SessionStart——终端挂掉后 resume
   *  起来不会有 Stop；listWithCounts 查询填充）——前端帧态丢失/重挂载时的权威兜底。 */
  turnOpen?: boolean;
  /** 最新一条 hook 事件类型（listWithCounts 查询填充）——web 状态总线判「关闭」
   *  （SessionEnd）不必再为每个会话拉事件。 */
  lastEventType?: string | null;
  /** 最新回合以失败收尾且其后无实质活动（listWithCounts 派生）——web 状态机
   *  判 failed（卡片/项目卡红框提示）。哑事件（Notification）不顶掉它。 */
  lastTurnFailed?: boolean;
  /** 这个会话真跑过（有过 UserPromptSubmit 或收尾事件；listWithCounts 查询填充）。
   *  「有没有转录」的判据要用它：没跑过的会话本来就还没写过转录，没内容不是丢失。 */
  hasRun?: boolean;
  /** 自动移除时刻（= lastSeenAt + 该档保留窗；listWithCounts 派生，两档——没等到
   *  用户 prompt 的新会话快过期，收到过 prompt 的走设置页「无操作会话 n 天后自动
   *  移除」那条线；会话行剩余存活倒计时即读它）。 */
  autoDeleteAt?: string | null;
  /** 还没等到用户 prompt（listWithCounts 派生）——编排的会话选择器按它排除短
   *  有效期会话，与 autoDeleteAt 的档位同一判据。 */
  promptless?: boolean;
  /** 最新一条助手侧对话消息（闭轮/压缩收尾）的事件 id：会话卡「有更新」标识拿它
   *  跟服务端已读位置比对。用户开轮气泡自带投递状态（排队中/发送中/已发出），不计入。 */
  lastMessageEventId?: number | null;
  /** 上次打开该会话时看到的最新对话消息事件 id（跨终端共享的已读位置；
   *  NULL = 从未在任何终端打开过 → 不提醒）。 */
  lastReadEventId?: number | null;
}

/** 没等到用户 prompt 的新会话快过期窗（ms）= 1 小时：新建会话要看得见，但无 prompt
 *  的会话不配占 90 天窗口。 */
export const PROMPTLESS_GRACE_MS = 60 * 60_000;

/** 无操作保留窗（ms）= settings `sessions.idleDays`（缺省/坏值回落默认）。 */
function sessionIdleRetentionMs(): number {
  return (
    (readDaemonSettingsSync().sessions?.idleDays ?? DEFAULT_SESSION_IDLE_DAYS) * 86_400_000
  );
}

/** 未建档实例（懒建档宿主首条消息前）充当会话卡时的保留期：与没等到 prompt 的新会话
 *  同一档窗。起点必须是实例建档时刻——卡片上显示的时刻就是它，期限多出一点，倒计时
 *  按小时向上取整就会把 1 小时显示成 2 小时。到期即翻转为已过期——实例快照只在值变时推，
 *  前端不必自己计时。 */
export function unboundRetentionOf(
  inst: { createdAt: string },
  now: number = Date.now(),
): { autoDeleteAt: string; autoDeleteExpired: boolean } {
  const deadline = Date.parse(inst.createdAt) + PROMPTLESS_GRACE_MS;
  return { autoDeleteAt: new Date(deadline).toISOString(), autoDeleteExpired: now >= deadline };
}

/**
 * 「失败收尾」的 SQL 判据：各 harness 的 closeFailed 并集（claude = StopFailure）。
 * lastTurnFailed 的比较键——失败收尾之后有开轮/工具事件或更新的正常收尾即不算。
 */
function failCloseSql(alias: string): string {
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
function turnCloseSql(alias: string): string {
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
function turnUpsSql(alias: string): string {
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
function turnActivitySql(alias: string): string {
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
function conversationEventSpecs(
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
function lastMessageEventSql(): string {
  const parts = conversationEventSpecs(true).map(({ type, cond }, n) => {
    const a = `lm${n}`;
    return `COALESCE((SELECT ${a}.id FROM hook_events ${a} WHERE ${a}.session_id = s.session_id AND ${a}.event_type = '${type}' AND ${cond(a)} ORDER BY ${a}.id DESC LIMIT 1), 0)`;
  });
  return `MAX(${parts.join(', ')})`;
}

/** 回合开合用到的事件 id（列表行与单会话同一组）。 */
interface TurnSignalIds {
  lastUps?: number | null;
  lastClose?: number | null;
  lastActivity?: number | null;
}

/** 回合开合（列表行与单会话同一判据）：开轮事件或「回合在跑」的信号晚于最后一次收尾。 */
function isTurnOpen(ids: TurnSignalIds): boolean {
  const close = ids.lastClose == null ? null : Number(ids.lastClose);
  const afterClose = (id: number | null | undefined): boolean =>
    id != null && (close == null || Number(id) > close);
  return afterClose(ids.lastUps) || afterClose(ids.lastActivity);
}

/**
 * sessions 表：daemon 自存的会话标题（不写回 Claude Code 内部文件）。
 * 双向 rename：读 = payload session_title diff；写 = pending_title 经 hook sessionTitle 输出生效。
 */
export class SessionRepository {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * 事件到达时 upsert（刷新 last_seen_at，project_id 首次非空时补上）。
   * `at` = 事件真实时刻（拉取式采集回填历史时带上）；`last_seen_at` 只增不减——
   * 回填的旧事件晚到，不能把一个活跃会话的时间往回拨。
   */
  touch(sessionId: string, projectId?: number | null, at?: string | null): SessionRow {
    const now = at ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, project_id, last_seen_at, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_seen_at = MAX(sessions.last_seen_at, excluded.last_seen_at),
           project_id = COALESCE(sessions.project_id, excluded.project_id)`,
      )
      .run(sessionId, projectId ?? null, now, now);
    return this.getBySessionId(sessionId)!;
  }

  getBySessionId(sessionId: string): SessionRow | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId);
    return row ? toSession(row) : undefined;
  }

  /** 仪表盘用：会话总数不受列表 200 上限影响。 */
  countAll(): number {
    return Number(
      (this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n,
    );
  }

  list(projectId?: number): SessionRow[] {
    // 创建时间固定排序（不随活跃跳动）。联邦 caller 范围（ALS）与显式 projectId 取交集。
    const scope = scopeProjectsFilter('project_id');
    if (projectId === undefined) {
      const rows = this.db
        .prepare(`SELECT * FROM sessions WHERE 1=1${scope.sql} ORDER BY created_at DESC LIMIT 200`)
        .all(...scope.params);
      return rows.map(toSession);
    }
    if (!projectInScope(projectId)) return [];
    const rows = this.db
      .prepare(
        'SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at DESC LIMIT 200',
      )
      .all(projectId);
    return rows.map(toSession);
  }

  /**
   * 全局搜索的会话名路：已生效标题 LIKE（`pending_title` 还没经 hook 下发，
   * 不搜）。表只有几十行，LIKE 全扫毫秒级；最近活跃在前。
   */
  searchByTitle(q: string, limit: number): SessionRow[] {
    const needle = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const scope = scopeProjectsFilter('project_id');
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions WHERE title LIKE ? ESCAPE '\\'${scope.sql} ORDER BY last_seen_at DESC LIMIT ?`,
      )
      .all(needle, ...scope.params, limit);
    return rows.map(toSession);
  }

  /**
   * 会话列表 + 事件计数（任务视图左栏用）：LEFT JOIN 一次查出避免 N+1。
   * 计数不过滤项目（会话可能有跨项目事件），与事件链的 sessionId-only 语义一致。
   *
   * `sessionIds` = 只算这几行（增量补丁用）：事件只会改动它自己那条会话的
   * 「最新事件 / 回合开合」判据，没必要为了一条事件把 200 行全部重算一遍。
   */
  listWithCounts(projectId?: number, sessionIds?: readonly string[]): SessionRow[] {
    // harness = 最新事件的 source（计算字段，sessions 表零 schema 变更）。
    // 计数走相关子查询而不是 LEFT JOIN + GROUP BY：后者对全库事件做一遍分组，
    // 23 万事件时要 123ms，子查询只扫各自的索引区间，实测 69ms。
    const base =
      'SELECT s.*, (SELECT COUNT(*) FROM hook_events e WHERE e.session_id = s.session_id) AS event_count, ' +
      '(SELECT e2.source FROM hook_events e2 WHERE e2.session_id = s.session_id ORDER BY e2.id DESC LIMIT 1) AS harness, ' +
      '(SELECT e5.event_type FROM hook_events e5 WHERE e5.session_id = s.session_id ORDER BY e5.id DESC LIMIT 1) AS last_event_type, ' +
      `(SELECT MAX(e3.id) FROM hook_events e3 WHERE e3.session_id = s.session_id AND ${turnUpsSql('e3')}) AS last_ups, ` +
      `(SELECT MAX(e6.id) FROM hook_events e6 WHERE e6.session_id = s.session_id AND ${turnCloseSql('e6')}) AS last_close, ` +
      `(SELECT MAX(e7.id) FROM hook_events e7 WHERE e7.session_id = s.session_id AND ${turnActivitySql('e7')}) AS last_activity, ` +
      '(SELECT MAX(e4.id) FROM hook_events e4 WHERE e4.session_id = s.session_id AND e4.event_type IN (\'Stop\', \'StopFailure\', \'SessionEnd\')) AS last_stop, ' +
      `(SELECT MAX(e8.id) FROM hook_events e8 WHERE e8.session_id = s.session_id AND ${failCloseSql('e8')}) AS last_fail_close, ` +
      `(${lastMessageEventSql()}) AS last_message_event_id ` +
      'FROM sessions s';
    const where: string[] = [];
    const params: Array<number | string> = [];
    if (projectId !== undefined) {
      // 显式 projectId 与联邦 caller 范围（ALS）取交集：范围外恒空
      if (!projectInScope(projectId)) return [];
      where.push('s.project_id = ?');
      params.push(projectId);
    }
    const scope = scopeProjectsFilter('s.project_id');
    if (scope.sql) {
      where.push(scope.sql.replace(/^ AND /, ''));
      params.push(...scope.params);
    }
    if (sessionIds && sessionIds.length > 0) {
      where.push(`s.session_id IN (${sessionIds.map(() => '?').join(',')})`);
      params.push(...sessionIds);
    }
    const rows = this.db
      .prepare(
        `${base}${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY s.created_at DESC LIMIT 200`,
      )
      .all(...params);
    return rows.map((row) => {
      const raw = (row as { harness?: unknown }).harness;
      const lastUps = (row as { last_ups?: number | null }).last_ups;
      const lastClose = (row as { last_close?: number | null }).last_close;
      const lastActivity = (row as { last_activity?: number | null }).last_activity;
      const lastStop = (row as { last_stop?: number | null }).last_stop;
      const lastFailClose = (row as { last_fail_close?: number | null }).last_fail_close;
      const lastEventType = (row as { last_event_type?: string | null }).last_event_type;
      const lastMessageEventId = (row as { last_message_event_id?: number | null })
        .last_message_event_id;
      return {
        ...toSession(row),
        eventCount: Number((row as { event_count: number }).event_count ?? 0),
        harness: isHarness(raw) ? raw : null,
        // 收尾判据含起落标记（见 turnCloseSql）；hasRun 仍只认真跑过的那几种事件
        // ——只来过一笔 SessionStart 的空会话不该被当成「转录丢了」。
        turnOpen: isTurnOpen({ lastUps, lastClose, lastActivity }),
        // 最新回合以失败收尾（StopFailure 一类）且其后无实质活动：StopFailure 后
        // 宿主会补 Notification（等输入提醒）等哑事件——「最新事件类型」判据会被
        // 它顶掉（2026-12-13 实测），按事件 id 比较才稳。
        lastTurnFailed:
          lastFailClose != null &&
          (lastUps == null || Number(lastFailClose) > Number(lastUps)) &&
          (lastActivity == null || Number(lastFailClose) > Number(lastActivity)) &&
          (lastClose == null || Number(lastFailClose) >= Number(lastClose)),
        lastEventType: lastEventType ?? null,
        lastMessageEventId:
          lastMessageEventId != null && Number(lastMessageEventId) > 0
            ? Number(lastMessageEventId)
            : null,
        hasRun: lastUps != null || lastStop != null,
        // 自动移除时刻（唯一判据/期限实现）两档：没等到用户 prompt（无 ups）的
        // 新会话 1 小时快过期；收到过 prompt 的走 settings `sessions.idleDays`。
        // 期限随行下发，web 渲染剩余存活倒计时；SessionSweeper 过期即清。
        autoDeleteAt: new Date(
          Date.parse(String(row.last_seen_at)) +
            (lastUps == null ? PROMPTLESS_GRACE_MS : sessionIdleRetentionMs()),
        ).toISOString(),
        promptless: lastUps == null,
      };
    });
  }

  /** 单会话最新一条对话消息（含用户开轮）的事件 id——已读位置的夹取上界；无消息 = null。 */
  latestMessageEventIdOf(sessionId: string): number | null {
    const parts = conversationEventSpecs().map(({ type, cond }, n) => {
      const a = `lm${n}`;
      return `COALESCE((SELECT ${a}.id FROM hook_events ${a} WHERE ${a}.session_id = ? AND ${a}.event_type = '${type}' AND ${cond(a)} ORDER BY ${a}.id DESC LIMIT 1), 0)`;
    });
    const row = this.db
      .prepare(`SELECT MAX(${parts.join(', ')}) AS id`)
      .get(...parts.map(() => sessionId)) as { id?: number | null } | undefined;
    const id = row?.id != null ? Number(row.id) : 0;
    return id > 0 ? id : null;
  }

  /**
   * 标记已读到 `eventId`（缺省 = 当前最新对话消息）：夹到该会话最新消息 id 以内、
   * 单调只增（多终端并发/乱序不回退）。返回落定值与是否变化（变化才广播）。
   */
  markRead(
    sessionId: string,
    eventId?: number | null,
  ): { lastReadEventId: number | null; changed: boolean } {
    const before = this.getBySessionId(sessionId)?.lastReadEventId ?? null;
    const latest = this.latestMessageEventIdOf(sessionId);
    if (latest == null) return { lastReadEventId: before, changed: false };
    const requested =
      eventId != null && Number.isFinite(eventId) && eventId > 0
        ? Math.min(Math.floor(eventId), latest)
        : latest;
    if (before != null && before >= requested) {
      return { lastReadEventId: before, changed: false };
    }
    this.db
      .prepare('UPDATE sessions SET last_read_event_id = ? WHERE session_id = ?')
      .run(requested, sessionId);
    return { lastReadEventId: requested, changed: true };
  }

  /** 各会话按服务端已读位置之后的未读对话消息数（只算给定 id，一次批量）。 */
  unreadCountsFor(sessionIds: readonly string[]): Record<string, number> {
    const ids = [...new Set(sessionIds.filter((s) => s !== ''))].slice(0, 200);
    if (ids.length === 0) return {};
    const rows = this.db
      .prepare(
        `SELECT session_id, last_read_event_id FROM sessions WHERE session_id IN (${ids.map(() => '?').join(',')})`,
      )
      .all(...ids) as Array<{ session_id: string; last_read_event_id?: number | null }>;
    const offsets: Record<string, number> = {};
    for (const r of rows) {
      if (r.last_read_event_id != null && Number(r.last_read_event_id) > 0) {
        offsets[String(r.session_id)] = Number(r.last_read_event_id);
      }
    }
    return this.unreadCountsSince(offsets);
  }

  /**
   * 各会话在给定偏移（上次打开时的最后消息 id）之后还有多少条助手侧对话消息——
   * 判据同 lastMessageEventSql。按事件类型走 (session_id, event_type, id) 索引区间
   * 计数；一次查询批量算完（会话卡「有更新」角标的未读数）。
   */
  unreadCountsSince(offsets: Readonly<Record<string, number>>): Record<string, number> {
    const entries = Object.entries(offsets).filter(
      ([sid, after]) => sid !== '' && Number.isFinite(after) && after > 0,
    );
    if (entries.length === 0) return {};
    const specs = conversationEventSpecs(true);
    const counts = specs
      .map(({ type, cond }, n) => {
        const a = `uc${n}`;
        return `(SELECT COUNT(*) FROM hook_events ${a} WHERE ${a}.session_id = o.sid AND ${a}.event_type = '${type}' AND ${a}.id > o.off AND ${cond(a)})`;
      })
      .join(' + ');
    const sql =
      `WITH o(sid, off) AS (VALUES ${entries.map(() => '(?, ?)').join(', ')}) ` +
      `SELECT o.sid AS sid, ${counts} AS n FROM o`;
    const rows = this.db
      .prepare(sql)
      .all(...entries.flatMap(([sid, after]) => [sid, after])) as Array<{ sid: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[String(r.sid)] = Number(r.n ?? 0);
    return out;
  }

  /**
   * 单会话 turnOpen（消息域 auto 裁决的忙/闲基准）：语义与 listWithCounts 的
   * 计算字段完全一致（同 `isTurnOpen`）。会话不存在 → null；
   * 存在但零事件 → false（同列表口径：无 ups 即不判开）。
   */
  turnOpenOf(sessionId: string): boolean | null {
    const row = this.db
      .prepare(
        'SELECT ' +
        `(SELECT MAX(e3.id) FROM hook_events e3 WHERE e3.session_id = ? AND ${turnUpsSql('e3')}) AS last_ups, ` +
        `(SELECT MAX(e6.id) FROM hook_events e6 WHERE e6.session_id = ? AND ${turnCloseSql('e6')}) AS last_close, ` +
        `(SELECT MAX(e7.id) FROM hook_events e7 WHERE e7.session_id = ? AND ${turnActivitySql('e7')}) AS last_activity`,
      )
      .get(sessionId, sessionId, sessionId) as
      | { last_ups?: number | null; last_close?: number | null; last_activity?: number | null }
      | undefined;
    if (!this.getBySessionId(sessionId)) return null;
    return isTurnOpen({
      lastUps: row?.last_ups ?? null,
      lastClose: row?.last_close ?? null,
      lastActivity: row?.last_activity ?? null,
    });
  }

  /**
   * 单会话「真跑过吗」（有过 UPS 或收尾事件），与 listWithCounts 的 `hasRun` 同一
   * 判据。打开终端前判转录是否**丢过**要用它：刚建、还没发第一条 prompt 的会话
   * 本来就还没有转录文件，那不算丢失。
   */
  hasRunOf(sessionId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM hook_events e WHERE e.session_id = ? AND e.event_type IN ('UserPromptSubmit','Stop','StopFailure','SessionEnd')) AS hit",
      )
      .get(sessionId) as { hit?: number } | undefined;
    return Number(row?.hit ?? 0) > 0;
  }

  /**
   * 最后一条**主回合**事件的真实时刻（排除 SubagentStop——后台子代理收尾与主回合
   * 无关，可在主回合停下后很久才异步到达）：「已中断」的盖过基准用它而不是
   * lastSeenAt，否则中断后被 SubagentStop 盖回「生成中」（256de1f1 实测）。
   * 事件名取生命周期表；无事件 / 会话不存在 → null。
   */
  lastMainEventAtOf(sessionId: string): string | null {
    const excluded = [...new Set(Object.values(HARNESS_LIFECYCLE).map((l) => l.subagentStop))]
      .map((t) => `'${t}'`)
      .join(',');
    const row = this.db
      .prepare(
        `SELECT created_at FROM hook_events
         WHERE session_id = ? AND event_type NOT IN (${excluded})
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId) as { created_at?: unknown } | undefined;
    return row ? String(row.created_at) : null;
  }

  /**
   * 单会话判活输入（`daemon/claude-liveness.ts` 的 `pidAliveOf` 消费形状）——
   * harness / lastEventType / eventCount 都是 listWithCounts 的计算字段，单行版与
   * 列表版同源同判据（同 turnOpenOf 的先例）。会话不存在 → null。
   */
  livenessRowOf(sessionId: string): {
    sessionId: string;
    harness: Harness | null;
    lastSeenAt: string;
    lastEventType: string | null;
    eventCount: number;
  } | null {
    const row = this.db
      .prepare(
        'SELECT s.session_id, s.last_seen_at, COUNT(e.id) AS event_count, ' +
          "(SELECT e2.source FROM hook_events e2 WHERE e2.session_id = s.session_id ORDER BY e2.id DESC LIMIT 1) AS harness, " +
          "(SELECT e5.event_type FROM hook_events e5 WHERE e5.session_id = s.session_id ORDER BY e5.id DESC LIMIT 1) AS last_event_type " +
          'FROM sessions s LEFT JOIN hook_events e ON e.session_id = s.session_id ' +
          'WHERE s.session_id = ? GROUP BY s.session_id',
      )
      .get(sessionId) as
      | {
          session_id?: unknown;
          last_seen_at?: unknown;
          event_count?: unknown;
          harness?: unknown;
          last_event_type?: unknown;
        }
      | undefined;
    if (!row) return null;
    const harness = row.harness;
    return {
      sessionId: String(row.session_id),
      harness: isHarness(harness) ? harness : null,
      lastSeenAt: String(row.last_seen_at),
      lastEventType: row.last_event_type == null ? null : String(row.last_event_type),
      eventCount: Number(row.event_count ?? 0),
    };
  }

  /**
   * dashboard 改名：display 名（title）立即落，pending_title 负责把新名同步给
   * Claude 侧（下次 SessionStart(resume)/UserPromptSubmit 经 hook 下发）——dashboard
   * 不再替闲置会话代持旧名，徽标只表示「Claude 侧还没同步」。
   * 幂等短路：title 与当前生效名相同 → 不进待生效态（已有 pending 视为撤销，一并清掉）；
   * 与当前 pending 相同 → 维持 pending 原样返回。只有名称实际变化才写 pending。
   */
  setPendingTitle(sessionId: string, title: string): SessionRow | undefined {
    const row = this.getBySessionId(sessionId);
    if (!row) return undefined;
    // 与当前 pending 相同 → 幂等维持（须先于同名判断：title 已随写入同步为新值）。
    if (row.pendingTitle === title) return row;
    // 传入当前生效名（无 pending）→ 真同名 no-op；有 pending → 改回生效名 = 撤销。
    if (row.title === title) {
      if (row.pendingTitle != null) {
        this.db.prepare('UPDATE sessions SET pending_title = NULL WHERE session_id = ?').run(sessionId);
      }
      return this.getBySessionId(sessionId);
    }
    this.db
      .prepare('UPDATE sessions SET title = ?, pending_title = ? WHERE session_id = ?')
      .run(title, title, sessionId);
    return this.getBySessionId(sessionId);
  }

  /**
   * hook 上报的 session_title diff（兜底自纠通道）：
   * - 确认主通道 = 交付落定（confirmPendingTitle）：sessionTitle 随 hook 响应下发即视为生效。
   * - reported diff 分支保留作兜底——会话未真正应用时，下一次上报的旧标题经 diff 通道把
   *   title 改回（自纠）；pending 存在时忽略外部值（pending 更晚创建）。
   * - 返回是否发生了标题变化（供 bus 发 session.renamed）。
   */
  applyReportedTitle(sessionId: string, reportedTitle: string | null): boolean {
    const row = this.getBySessionId(sessionId);
    if (!row) return false;
    if (row.pendingTitle != null) {
      // pending 已被 hook 下发并生效后，reported 会带新标题——此时清 pending 并采纳。
      if (reportedTitle === row.pendingTitle) {
        this.db
          .prepare('UPDATE sessions SET title = ?, pending_title = NULL WHERE session_id = ?')
          .run(reportedTitle, sessionId);
        return row.title !== reportedTitle;
      }
      return false;
    }
    if (reportedTitle != null && reportedTitle !== row.title) {
      this.db
        .prepare('UPDATE sessions SET title = ? WHERE session_id = ?')
        .run(reportedTitle, sessionId);
      return true;
    }
    return false;
  }

  /** 交付确认：sessionTitle 已随本次 hook 响应下发——pending 落定为已生效标题。 */
  confirmPendingTitle(sessionId: string, title: string): boolean {
    const res = this.db
      .prepare(
        'UPDATE sessions SET title = ?, pending_title = NULL WHERE session_id = ? AND pending_title = ?',
      )
      .run(title, sessionId, title);
    return res.changes > 0;
  }

  /**
   * 宿主 RPC 改名落定（titles 面写通道成功后调用）：title 直接落 + 清任何
   * pending——该通道无 hook 回执，pending 机制不适用（挂了永不 confirm）。
   */
  setTitle(sessionId: string, title: string): SessionRow | undefined {
    this.db
      .prepare('UPDATE sessions SET title = ?, pending_title = NULL WHERE session_id = ?')
      .run(title, sessionId);
    return this.getBySessionId(sessionId);
  }

  /** 会话级通知通道选择：null = 继承项目（[] = 本会话不发外发通道）。行不存在返回 undefined。 */
  setNotifyChannelIds(sessionId: string, ids: string[] | null): SessionRow | undefined {
    if (!this.getBySessionId(sessionId)) return undefined;
    this.db
      .prepare('UPDATE sessions SET notify_channel_ids = ? WHERE session_id = ?')
      .run(ids == null ? null : JSON.stringify(ids), sessionId);
    return this.getBySessionId(sessionId);
  }

  /** 会话级应用通道目标群覆盖：null = 全部继承项目。行不存在返回 undefined。 */
  setNotifyTargets(sessionId: string, targets: Record<string, string> | null): SessionRow | undefined {
    if (!this.getBySessionId(sessionId)) return undefined;
    this.db
      .prepare('UPDATE sessions SET notify_targets = ? WHERE session_id = ?')
      .run(targets == null ? null : JSON.stringify(targets), sessionId);
    return this.getBySessionId(sessionId);
  }

  remove(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  }

  /** 归档项目时清空其全部会话行（事件/派发先清，见归档路由）。 */
  removeByProject(projectId: number): number {
    return Number(
      this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(projectId).changes,
    );
  }
}

function toSession(row: Record<string, unknown>): SessionRow {
  let notifyChannelIds: string[] | null = null;
  if (row.notify_channel_ids != null) {
    try {
      const parsed: unknown = JSON.parse(String(row.notify_channel_ids));
      if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) {
        notifyChannelIds = parsed as string[];
      }
    } catch {
      // 坏 JSON 当 NULL（继承项目）
    }
  }
  return {
    sessionId: String(row.session_id),
    projectId: row.project_id == null ? null : Number(row.project_id),
    title: row.title == null ? null : String(row.title),
    pendingTitle: row.pending_title == null ? null : String(row.pending_title),
    lastSeenAt: String(row.last_seen_at),
    createdAt: String(row.created_at),
    notifyChannelIds,
    notifyTargets: parseTargets(row.notify_targets),
    lastReadEventId:
      row.last_read_event_id == null ? null : Number(row.last_read_event_id),
  };
}

/** 目标群表：坏 JSON / 非字符串值当 NULL（发送时按缺目标报错）。 */
function parseTargets(raw: unknown): Record<string, string> | null {
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const entries = Object.entries(parsed as Record<string, unknown>).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    );
    return entries.length > 0 ? Object.fromEntries(entries) : null;
  } catch {
    return null;
  }
}
