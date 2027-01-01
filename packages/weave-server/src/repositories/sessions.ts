import type { DatabaseSync } from 'node:sqlite';
import { HARNESS_LIFECYCLE, isHarness, type Harness } from '@weavecode/core';
import { projectInScope, scopeProjectsFilter, scopedProjectIds } from '../daemon/caller-scope.js';
import {
  conversationEventSpecs,
  failCloseSql,
  isTurnOpen,
  lastMessageEventSql,
  turnActivitySql,
  turnCloseSql,
  turnUpsSql,
} from './session-events.js';
import { autoDeleteAtOf, sessionIdleRetentionMs } from './session-retention.js';
import { toSession, type SessionRow } from './session-rows.js';
import type { VisualRef } from '../hooks/visualizations.js';

export { PROMPTLESS_GRACE_MS, unboundRetentionOf } from './session-retention.js';
export type { SessionRow } from './session-rows.js';

/**
 * sessions 表：daemon 自存的会话标题（不写回 Claude Code 内部文件）。
 * 双向 rename：读 = payload session_title diff；写 = pending_title 经 hook sessionTitle 输出生效。
 */
export class SessionRepository {
  /** sessionId → 列表派生字段缓存（事件账/会话行/保留窗任一变化即失效）。 */
  private readonly countsCache = new Map<string, CountsCacheEntry>();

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

  getByTitle(title: string): SessionRow | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM sessions WHERE title = ? OR pending_title = ? ORDER BY last_seen_at DESC LIMIT 1',
      )
      .get(title, title);
    return row ? toSession(row) : undefined;
  }

  /** 仪表盘用：会话总数。 */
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
        .prepare(`SELECT * FROM sessions WHERE 1=1${scope.sql} ORDER BY created_at DESC`)
        .all(...scope.params);
      return rows.map(toSession);
    }
    if (!projectInScope(projectId)) return [];
    const rows = this.db
      .prepare(
        'SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at DESC',
      )
      .all(projectId);
    return rows.map(toSession);
  }

  /** 全部会话 id（tracker seed 重放用）。 */
  allSessionIds(): string[] {
    const scope = scopeProjectsFilter('project_id');
    const rows = this.db
      .prepare(`SELECT session_id FROM sessions WHERE 1=1${scope.sql}`)
      .all(...scope.params) as Array<{ session_id: string }>;
    return rows.map((r) => String(r.session_id));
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

  /** 全局搜索会话路：全部已生效标题的会话（联邦 ALS 范围下推 SQL）。 */
  listAllForSearch(): SessionRow[] {
    const scope = scopeProjectsFilter('project_id');
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE title IS NOT NULL${scope.sql}`)
      .all(...scope.params);
    return rows.map(toSession);
  }

  /** 批量按 id 取会话行（搜索消息路补会话元数据，避免逐条 N+1）。 */
  getBySessionIds(sessionIds: readonly string[]): Map<string, SessionRow> {
    const out = new Map<string, SessionRow>();
    const ids = [...new Set(sessionIds)];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT * FROM sessions WHERE session_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk);
      for (const row of rows) {
        const s = toSession(row);
        out.set(s.sessionId, s);
      }
    }
    return out;
  }

  /**
   * 会话列表 + 事件计数（任务视图左栏用）：LEFT JOIN 一次查出避免 N+1。
   * 计数不过滤项目（会话可能有跨项目事件），与事件链的 sessionId-only 语义一致。
   *
   * `sessionIds` = 只算这几行（增量补丁用）：事件只会改动它自己那条会话的
   * 「最新事件 / 回合开合」判据，没必要为了一条事件把全部行重算一遍。
   * 不设 SQL 行数上限——列表按归档分区由路由层裁，上限会按 created_at 把
   * 最老的活跃会话连同归档行一起截掉（旧 200 上限的根因）。
   */
  listWithCounts(projectId?: number, sessionIds?: readonly string[]): SessionRow[] {
    if (projectId !== undefined && !projectInScope(projectId)) return [];
    return this.listWithCountsScoped(
      projectId,
      sessionIds,
      scopedProjectIds(),
      sessionIdleRetentionMs(),
    );
  }

  /** 纯查询核心：不读 ALS / settings，上下文由调用方（含 worker 线程）显式传入。 */
  listWithCountsScoped(
    projectId: number | undefined,
    sessionIds: readonly string[] | undefined,
    scopeProjects: readonly number[] | null,
    idleRetentionMs: number,
  ): SessionRow[] {
    const where: string[] = [];
    const params: Array<number | string> = [];
    if (projectId !== undefined) {
      if (scopeProjects !== null && !scopeProjects.includes(projectId)) return [];
      where.push('s.project_id = ?');
      params.push(projectId);
    }
    if (scopeProjects !== null) {
      if (scopeProjects.length === 0) return [];
      where.push(`s.project_id IN (${scopeProjects.map(() => '?').join(',')})`);
      params.push(...scopeProjects);
    }
    if (sessionIds && sessionIds.length > 0) {
      where.push(`s.session_id IN (${sessionIds.map(() => '?').join(',')})`);
      params.push(...sessionIds);
    }
    const rows = this.db
      .prepare(
        `SELECT s.*, COALESCE(p.superagent, 0) AS project_superagent FROM sessions s LEFT JOIN projects p ON p.id = s.project_id${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY s.created_at DESC`,
      )
      .all(...params);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => String((r as { session_id: unknown }).session_id));
    // 每会话事件数 + 最大事件 id：两者任一变化 = 事件账变了，派生字段要重算。
    const stats = new Map<string, { n: number; maxId: number | null }>();
    const statRows = this.db
      .prepare(
        `SELECT session_id, n, max_id FROM hook_event_stats WHERE session_id IN (${ids.map(() => '?').join(',')})`,
      )
      .all(...ids) as Array<{ session_id: string; n: number; max_id: number | null }>;
    for (const s of statRows) {
      stats.set(String(s.session_id), {
        n: Number(s.n ?? 0),
        maxId: s.max_id == null ? null : Number(s.max_id),
      });
    }
    const derivedStmt = this.db.prepare(
      'SELECT ' +
        "(SELECT e2.source || char(31) || e2.event_type FROM hook_events e2 WHERE e2.session_id = s.session_id ORDER BY e2.id DESC LIMIT 1) AS last_event, " +
        `(SELECT MAX(e3.id) FROM hook_events e3 WHERE e3.session_id = s.session_id AND ${turnUpsSql('e3')}) AS last_ups, ` +
        `(SELECT MAX(e6.id) FROM hook_events e6 WHERE e6.session_id = s.session_id AND ${turnCloseSql('e6')}) AS last_close, ` +
        `(SELECT MAX(e7.id) FROM hook_events e7 WHERE e7.session_id = s.session_id AND ${turnActivitySql('e7')}) AS last_activity, ` +
        '(SELECT MAX(e4.id) FROM hook_events e4 WHERE e4.session_id = s.session_id AND e4.event_type IN (\'Stop\', \'StopFailure\', \'SessionEnd\')) AS last_stop, ' +
        `(SELECT MAX(e8.id) FROM hook_events e8 WHERE e8.session_id = s.session_id AND ${failCloseSql('e8')}) AS last_fail_close, ` +
        `(${lastMessageEventSql()}) AS last_message_event_id ` +
        'FROM (SELECT ? AS session_id) s',
    );
    const out: SessionRow[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const sessionId = String((row as { session_id: unknown }).session_id);
      seen.add(sessionId);
      const stat = stats.get(sessionId) ?? { n: 0, maxId: null };
      const key = `${JSON.stringify(row)}|${stat.n}|${stat.maxId}|${idleRetentionMs}`;
      const cached = this.countsCache.get(sessionId);
      let entry: CountsCacheEntry;
      if (cached && cached.key === key) {
        entry = cached;
      } else {
        const d = derivedStmt.get(sessionId) as Record<string, unknown> | undefined;
        const lastEvent = d?.last_event as string | null | undefined;
        const sep = lastEvent ? lastEvent.indexOf(String.fromCharCode(31)) : -1;
        const raw = sep >= 0 ? lastEvent!.slice(0, sep) : lastEvent;
        const lastUps = d?.last_ups as number | null | undefined;
        const lastClose = d?.last_close as number | null | undefined;
        const lastActivity = d?.last_activity as number | null | undefined;
        const lastStop = d?.last_stop as number | null | undefined;
        const lastFailClose = d?.last_fail_close as number | null | undefined;
        const lastMessageEventId = d?.last_message_event_id as number | null | undefined;
        entry = {
          key,
          eventCount: stat.n,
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
          lastEventType: sep >= 0 ? lastEvent!.slice(sep + 1) : null,
          lastMessageEventId:
            lastMessageEventId != null && Number(lastMessageEventId) > 0
              ? Number(lastMessageEventId)
              : null,
          hasRun: lastUps != null || lastStop != null,
          autoDeleteAt:
            Number((row as { project_superagent?: unknown }).project_superagent ?? 0) === 1
              ? null
              : autoDeleteAtOf(String(row.last_seen_at), lastUps == null, idleRetentionMs),
          promptless: lastUps == null,
        };
        this.countsCache.set(sessionId, entry);
      }
      out.push({
        ...toSession(row),
        eventCount: entry.eventCount,
        harness: entry.harness,
        turnOpen: entry.turnOpen,
        lastTurnFailed: entry.lastTurnFailed,
        lastEventType: entry.lastEventType,
        lastMessageEventId: entry.lastMessageEventId,
        hasRun: entry.hasRun,
        autoDeleteAt: entry.autoDeleteAt,
        promptless: entry.promptless,
      });
    }
    if (this.countsCache.size > 1000) {
      for (const id of this.countsCache.keys()) if (!seen.has(id)) this.countsCache.delete(id);
    }
    return out;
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
    return this.unreadCountsForScoped(sessionIds, scopedProjectIds());
  }

  unreadCountsForScoped(
    sessionIds: readonly string[],
    scopeProjects: readonly number[] | null,
  ): Record<string, number> {
    const ids = [...new Set(sessionIds.filter((s) => s !== ''))].slice(0, 200);
    if (ids.length === 0) return {};
    if (scopeProjects !== null && scopeProjects.length === 0) return {};
    const params: Array<string | number> = [...ids];
    let scopeClause = '';
    if (scopeProjects !== null) {
      scopeClause = ` AND project_id IN (${scopeProjects.map(() => '?').join(',')})`;
      params.push(...scopeProjects);
    }
    const rows = this.db
      .prepare(
        `SELECT session_id, last_read_event_id FROM sessions WHERE session_id IN (${ids.map(() => '?').join(',')})${scopeClause}`,
      )
      .all(...params) as Array<{ session_id: string; last_read_event_id?: number | null }>;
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

  lastMainEventAtOfMany(sessionIds: readonly string[]): Record<string, string> {
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (ids.length === 0) return {};
    const excluded = [...new Set(Object.values(HARNESS_LIFECYCLE).map((l) => l.subagentStop))]
      .map((t) => `'${t}'`)
      .join(',');
    const stmt = this.db.prepare(
      `SELECT created_at FROM hook_events
       WHERE session_id = ? AND event_type NOT IN (${excluded})
       ORDER BY id DESC LIMIT 1`,
    );
    const out: Record<string, string> = {};
    for (const id of ids) {
      const row = stmt.get(id) as { created_at?: unknown } | undefined;
      if (row) out[id] = String(row.created_at);
    }
    return out;
  }

  /**
   * 单会话判活输入（`@weavecode/harness` 的 `pidAliveOf` 消费形状）——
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
        'SELECT s.session_id, s.last_seen_at, COALESCE(st.n, 0) AS event_count, ' +
          "(SELECT e2.source || char(31) || e2.event_type FROM hook_events e2 WHERE e2.session_id = s.session_id ORDER BY e2.id DESC LIMIT 1) AS last_event " +
          'FROM sessions s LEFT JOIN hook_event_stats st ON st.session_id = s.session_id ' +
          'WHERE s.session_id = ?',
      )
      .get(sessionId) as
      | {
          session_id?: unknown;
          last_seen_at?: unknown;
          event_count?: unknown;
          last_event?: unknown;
        }
      | undefined;
    if (!row) return null;
    const lastEvent = typeof row.last_event === 'string' ? row.last_event : null;
    const sep = lastEvent ? lastEvent.indexOf(String.fromCharCode(31)) : -1;
    const harness = sep >= 0 ? lastEvent!.slice(0, sep) : lastEvent;
    return {
      sessionId: String(row.session_id),
      harness: isHarness(harness) ? harness : null,
      lastSeenAt: String(row.last_seen_at),
      lastEventType: sep >= 0 ? lastEvent!.slice(sep + 1) : null,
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

  /** Stop 事件入库时记下最近一次渲染块引用（粘性：无引用的 Stop 不覆盖）。 */
  setVisualRef(sessionId: string, ref: VisualRef): void {
    this.db
      .prepare('UPDATE sessions SET visual_ref = ? WHERE session_id = ?')
      .run(JSON.stringify(ref), sessionId);
  }

  /** 镜像重写用：项目下全部会话的挂起标题与渲染块引用（不设列表 200 行上限）。 */
  mirrorRows(projectId: number): Array<{
    sessionId: string;
    pendingTitle: string | null;
    visualRef: VisualRef | null;
  }> {
    const rows = this.db
      .prepare('SELECT session_id, pending_title, visual_ref FROM sessions WHERE project_id = ?')
      .all(projectId) as Array<{ session_id: string; pending_title: string | null; visual_ref: string | null }>;
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      pendingTitle: row.pending_title ?? null,
      visualRef: parseVisualRef(row.visual_ref),
    }));
  }

  /** 存量会话补算 visual_ref 用：还没有引用记录的会话 id。 */
  sessionsWithoutVisualRef(): string[] {
    return (
      this.db.prepare('SELECT session_id FROM sessions WHERE visual_ref IS NULL').all() as Array<{
        session_id: string;
      }>
    ).map((row) => String(row.session_id));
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
    this.countsCache.delete(sessionId);
  }

  /** 归档项目时清空其全部会话行（事件/派发先清，见归档路由）。 */
  removeByProject(projectId: number): number {
    const changes = Number(
      this.db.prepare('DELETE FROM sessions WHERE project_id = ?').run(projectId).changes,
    );
    this.countsCache.clear();
    return changes;
  }
}

interface CountsCacheEntry {
  key: string;
  eventCount: number;
  harness: Harness | null;
  turnOpen: boolean;
  lastTurnFailed: boolean;
  lastEventType: string | null;
  lastMessageEventId: number | null;
  hasRun: boolean;
  autoDeleteAt: string | null;
  promptless: boolean;
}

function parseVisualRef(raw: string | null): VisualRef | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<VisualRef> | null;
    if (
      parsed &&
      typeof parsed.line === 'string' &&
      typeof parsed.path === 'string' &&
      typeof parsed.at === 'string'
    ) {
      return { line: parsed.line, path: parsed.path, at: parsed.at };
    }
  } catch {
    // 坏 JSON 当没有
  }
  return null;
}
