import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { HARNESS_LIFECYCLE, type Harness } from '@weavecode/core';
import { readDaemonSettingsSync, DEFAULT_EVENT_RETENTION_DAYS } from '../daemon/settings.js';
import { scopeProjectsFilter } from '../daemon/caller-scope.js';
import { promptHashOf } from '../hooks/delivery/ack-gate.js';
import type { NormalizedHookPayload } from '../hooks/types.js';
import { conversationEventSpecs } from './session-events.js';

export interface ConversationTimeBound {
  at: string;
  rank: number;
  hookId: number | null;
}

/** 作答回显按时间线游标取源时的同刻界（answer rank=1）。 */
export interface ToolEchoBound {
  at: string;
  includeSameTime: boolean;
  idBound: { id: number; above: boolean } | null;
}

export interface HookEventInput {
  projectId: number;
  source: Harness;
  eventType: string;
  sessionId?: string;
  /** Serialized JSON payload captured from the agent hook. */
  payload: string;
  /**
   * 事件真实时刻（ISO）。缺省 = 插入时刻。只有**拉取式**采集（`logs` 槽）会带：
   * 回填的历史行若印成插入时刻，会话列表与对话气泡的时序会全糊在一起。
   */
  createdAt?: string;
}

export interface HookEventRow {
  id: number;
  projectId: number;
  source: string;
  eventType: string;
  sessionId: string | null;
  payload: string;
  createdAt: string;
}

/** seed 重放行（payload 已解析，供 question/activity 两个 tracker 共用）。 */
export interface SeedEventRow {
  source: string;
  payload: NormalizedHookPayload | null;
  createdAt: string;
}

export class HookEventRepository {
  /** 上次被动清理的 UTC 天序号（进程内标记；-1=本进程尚未清理过）。 */
  private lastPruneDay = -1;
  private readonly insertEvent: StatementSync;
  private readonly pruneByCutoff: StatementSync;

  constructor(private readonly db: DatabaseSync) {
    // 预编译语句复用：insert 是每 hook 事件的热路径（spool 回灌可达千条），
    // 不再逐次 prepare。
    this.insertEvent = db.prepare(
      `INSERT INTO hook_events (project_id, source, event_type, session_id, payload, created_at, prompt_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.pruneByCutoff = db.prepare(
      'DELETE FROM hook_events WHERE id IN (SELECT id FROM hook_events WHERE project_id = ? AND created_at < ? LIMIT ?)',
    );
  }

  /**
   * 重置被动清理的天标记：全局设置保存保留期后调用——下一条事件写入
   * 立即按新配置清理（否则要等次日跨天才重扫）。
   */
  resetPrune(): void {
    this.lastPruneDay = -1;
  }

  /** Append-only insert. Returns the new row id. */
  insert(input: HookEventInput): number {
    this.pruneExpired();
    return this.insertOne(input);
  }

  /** 批量插入（spool 积压回灌）：单事务 + 一次 prune，返回新行 id 列表。 */
  insertMany(inputs: readonly HookEventInput[], after?: (ids: number[]) => void): number[] {
    this.pruneExpired();
    const ids: number[] = [];
    this.db.exec('BEGIN IMMEDIATE'); // deferred 升级写锁时 busy_timeout 不重试，见 settings.ts writeMap
    try {
      for (const input of inputs) ids.push(this.insertOne(input));
      after?.(ids);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return ids;
  }

  /**
   * 开轮事件（与 inbox-worker 的回执判据同一事件名）入库即记正文 hash——剔除宿主
   * 生成文本后算（算法唯一实现 = ack-gate 的 `promptHashOf`），投递重发按它查
   * 「这条消息进没进会话」。其余事件不记。
   */
  private insertOne(input: HookEventInput): number {
    const result = this.insertEvent.run(
      input.projectId,
      input.source,
      input.eventType,
      input.sessionId ?? null,
      input.payload,
      input.createdAt ?? new Date().toISOString(),
      input.eventType === 'UserPromptSubmit' ? promptHashOf(promptOf(input.payload)) : null,
    );
    return Number(result.lastInsertRowid);
  }

  /** 该会话自 `sinceIso` 起正文 hash 相同的开轮事件 id（重发复核的快路径）；没有 = null。 */
  findPromptHashSince(sessionId: string, promptHash: string, sinceIso: string): number | null {
    const row = this.db
      .prepare(
        `SELECT id FROM hook_events
         WHERE session_id = ? AND prompt_hash = ? AND created_at >= ?
         ORDER BY id LIMIT 1`,
      )
      .get(sessionId, promptHash, sinceIso);
    return row == null ? null : Number(row.id);
  }

  /** 最新一条 UserPromptSubmit 的正文（无则 null）。 */
  latestPromptOf(sessionId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT json_extract(payload, '$.raw.prompt') AS prompt FROM hook_events
         WHERE session_id = ? AND event_type = 'UserPromptSubmit'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId) as { prompt: string | null } | undefined;
    return row?.prompt ?? null;
  }

  /**
   * 该会话自 `sinceIso` 起的开轮事件（id 升序）的正文：hash 没命中时按文本比对规则
   * 逐条认的回落路径——归一漏掉一类宿主改写时 hash 会整类失配，文本规则兜住。
   */
  listPromptsSince(
    sessionId: string,
    sinceIso: string,
    limit = 2000,
  ): Array<{ id: number; prompt: string }> {
    const rows = this.db
      .prepare(
        `SELECT id, json_extract(payload, '$.raw.prompt') AS prompt FROM hook_events
         WHERE session_id = ? AND event_type = 'UserPromptSubmit' AND created_at >= ?
         ORDER BY id LIMIT ?`,
      )
      .all(sessionId, sinceIso, limit) as Array<{ id: number; prompt: string | null }>;
    return rows.map((row) => ({ id: Number(row.id), prompt: row.prompt ?? '' }));
  }

  /**
   * 存量开轮事件补算 `prompt_hash`：升级后 daemon 启动时跑一次，分批事务、批间让出
   * 事件循环。没有正文的开轮事件也写（空串的 hash），否则每次启动都会被重新捞出。
   * 返回本次补算的行数。
   */
  async backfillPromptHash(): Promise<number> {
    // 先让出一拍：调用方 fire-and-forget，首条查询是同步的，别卡住启动链。
    await new Promise<void>((resolve) => setImmediate(resolve));
    // 不用 `prompt_hash IS NULL` 过滤（没有对应索引时一条 LIMIT 会把全部开轮事件
    // 扫完才返回，大库冷缓存下卡住事件循环几十秒）：按 id 分批扫、批内过滤、批间让出。
    const scan = this.db.prepare(
      `SELECT id, prompt_hash, payload FROM hook_events
       WHERE event_type = 'UserPromptSubmit' AND id > ?
       ORDER BY id LIMIT ?`,
    );
    const fill = this.db.prepare('UPDATE hook_events SET prompt_hash = ? WHERE id = ?');
    const batchSize = 200;
    let afterId = 0;
    let filled = 0;
    for (;;) {
      const rows = scan.all(afterId, batchSize) as Array<{
        id: number;
        prompt_hash: string | null;
        payload: string;
      }>;
      if (rows.length === 0) return filled;
      const pending = rows.filter((row) => row.prompt_hash === null);
      if (pending.length > 0) {
        // hash 在事务外算：事务只包住写，缩短持锁时间
        const updates = pending.map(
          (row) => [promptHashOf(promptOf(row.payload)), row.id] as const,
        );
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const [hash, id] of updates) fill.run(hash, id);
          this.db.exec('COMMIT');
        } catch (e) {
          this.db.exec('ROLLBACK');
          throw e;
        }
        filled += pending.length;
      }
      afterId = Number(rows[rows.length - 1].id);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /**
   * 被动清理（无定时任务）：每个 UTC 天只在本进程的首条写入时执行一次
   * DELETE——「下一次写入新一天日志时清理过期日志」。保留期读全局设置
   * （daemon settings.json → events.retentionDays，默认 90 天）。
   * created_at 为 ISO 字符串，字典序即时间序，直接比较即可；DELETE 留下
   * 的空页由后续写入复用（不做 VACUUM，避免写路径上的大段停顿）。
   */
  private pruneExpired(): void {
    const day = Math.floor(Date.now() / 86_400_000);
    if (day === this.lastPruneDay) return;
    const retentionDays =
      readDaemonSettingsSync().events?.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
    const cutoff = new Date((day - retentionDays) * 86_400_000).toISOString();
    // 分批删：单条大 DELETE 长时间占写锁；中途失败不记天标记，下条写入重试。
    // 按项目走 (project_id, created_at) 索引：裸 created_at 条件会全表扫大库并读穿 payload。
    const projects = this.db.prepare('SELECT id FROM projects').all() as Array<{ id?: unknown }>;
    for (const project of projects) {
      for (;;) {
        const n = Number(this.pruneByCutoff.run(Number(project.id), cutoff, 2_000).changes);
        if (n < 2_000) break;
      }
    }
    this.lastPruneDay = day;
  }

  /**
   * seed 重放用：预编译语句扫各会话最近 N 条事件，payload 解析一次供多个
   * tracker 共用（question 取尾部 12 条、activity 用全窗 50）。
   * 每 4 个会话让出一拍事件循环——冷缓存下逐会话读+解析动辄数秒，不能一口气
   * 占住主线程把启动链上的异步任务全拖住。
   */
  async recentBySessions(
    sessionIds: readonly string[],
    limitPerSession: number,
  ): Promise<Map<string, SeedEventRow[]>> {
    const stmt = this.db.prepare(
      'SELECT source, payload, created_at FROM hook_events WHERE session_id = ? ORDER BY id DESC LIMIT ?',
    );
    const out = new Map<string, SeedEventRow[]>();
    let scanned = 0;
    for (const sessionId of sessionIds) {
      const rows = stmt.all(sessionId, limitPerSession) as Array<{
        source: string;
        payload: string;
        created_at: string;
      }>;
      if (rows.length > 0) {
        const list: SeedEventRow[] = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i]!;
          let payload: NormalizedHookPayload | null = null;
          try {
            payload = JSON.parse(row.payload) as NormalizedHookPayload;
          } catch {
            payload = null;
          }
          list.push({ source: String(row.source), payload, createdAt: String(row.created_at) });
        }
        out.set(sessionId, list);
      }
      scanned++;
      if (scanned % 4 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return out;
  }

  /** seed 补采：某会话最新一条 Stop/SubagentStop（session_crons 声明性快照）。
   *  最近 50 条窗口可能被长回合的工具事件撑满，快照落在窗外——单独按索引取。 */
  latestStopSnapshot(sessionId: string): SeedEventRow | null {
    const stmt = this.db.prepare(
      `SELECT id, source, payload, created_at FROM hook_events
       WHERE session_id = ? AND event_type = ?
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    );
    let best: { id: number; source: string; payload: string; created_at: string } | undefined;
    for (const type of ['Stop', 'SubagentStop']) {
      const row = stmt.get(sessionId, type) as
        | { id: number; source: string; payload: string; created_at: string }
        | undefined;
      if (row && (!best || row.id > best.id)) best = row;
    }
    if (!best) return null;
    let payload: NormalizedHookPayload | null = null;
    try {
      payload = JSON.parse(best.payload) as NormalizedHookPayload;
    } catch {
      payload = null;
    }
    return { source: String(best.source), payload, createdAt: String(best.created_at) };
  }

  listByProject(projectId: number, limit = 100): HookEventRow[] {
    return this.db
      .prepare(
        'SELECT * FROM hook_events WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(projectId, limit)
      .map((row) => toHookEvent(row));
  }

  /**
   * 按会话查事件（最新窗口，返回升序——任务视图事件链保序）。
   * id 单调=插入序，消解 created_at 并列；取最新窗口后 reverse 成升序，
   * 返回序与原 ORDER BY created_at ASC 一致，调用方零适配。
   * `beforeId` 游标翻页：只取比游标更早的事件（组头「加载更早」向前翻 prompt）。
   */
  /** 删会话时连带清事件（append-only 表只有「删会话」与「保留期」两条删除路径）。 */
  deleteBySession(sessionId: string): number {
    return Number(
      this.db.prepare('DELETE FROM hook_events WHERE session_id = ?').run(sessionId).changes,
    );
  }

  /** 归档项目时清空其全部采集事件（含 session_id 为空的散行）。 */
  deleteByProject(projectId: number): number {
    return Number(
      this.db.prepare('DELETE FROM hook_events WHERE project_id = ?').run(projectId).changes,
    );
  }

  /** 仪表盘：事件总数（整表，COUNT(*) 走索引）。 */
  countAll(): number {
    return Number(
      (this.db.prepare('SELECT COUNT(*) AS n FROM hook_events').get() as { n: number }).n,
    );
  }

  /**
   * 某时刻以来的事件数。按项目循环查——只有 `(project_id, created_at)` 这条
   * 索引，裸 `WHERE created_at >= ?` 会整表扫（实测 12 万行）。
   */
  countSince(projectIds: readonly number[], sinceIso: string): number {
    const stmt = this.db.prepare(
      'SELECT COUNT(*) AS n FROM hook_events WHERE project_id = ? AND created_at >= ?',
    );
    let total = 0;
    for (const id of projectIds) total += Number((stmt.get(id, sinceIso) as { n: number }).n);
    return total;
  }

  /**
   * 仪表盘速率的**回填源**：窗口内逐秒分布（UTC 秒键，`YYYY-MM-DDTHH:MM:SS`）。
   * 只在 daemon 启动后首次读图时调一次，之后由 `DashboardRateCache` 增量维护。
   */
  seriesBySecond(projectIds: readonly number[], sinceIso: string): Array<{ at: string; n: number }> {
    const stmt = this.db.prepare(
      `SELECT substr(created_at, 1, 19) AS at, COUNT(*) AS n
       FROM hook_events WHERE project_id = ? AND created_at >= ? GROUP BY at`,
    );
    const bucket = new Map<string, number>();
    for (const id of projectIds) {
      for (const row of stmt.all(id, sinceIso) as Array<{ at: string; n: number }>) {
        bucket.set(row.at, (bucket.get(row.at) ?? 0) + Number(row.n));
      }
    }
    return [...bucket].map(([at, n]) => ({ at, n })).sort((a, b) => (a.at < b.at ? -1 : 1));
  }

  /**
   * 按工具名择行（最近的 limit 条，倒序）：计划正文只藏在 ExitPlanMode 与「写计划
   * 文件」两类调用里，`needle` 再按路径特征收一道——不筛就得把整轮工具调用连同
   * 几 MB 的 tool_input 一起捞回来。`payload` 是归一化 JSON（toolName 顶格），故
   * 直接按 `"toolName":"<名>"` 匹配，不必解 JSON。
   */
  listByTools(
    sessionId: string,
    tools: readonly string[],
    needle: string | null,
    limit: number,
    sinceId?: number,
  ): HookEventRow[] {
    if (tools.length === 0) return [];
    const conds = [
      'session_id = ?',
      "event_type IN ('PreToolUse','PostToolUse')",
      `(${tools.map(() => 'substr(payload, 1, 256) LIKE ?').join(' OR ')})`,
    ];
    const params: (string | number)[] = [sessionId, ...tools.map((t) => `%"toolName":"${t}"%`)];
    if (needle) {
      conds.push('substr(payload, 1, 8192) LIKE ?');
      params.push(`%${needle}%`);
    }
    // 扫描窗口（渐进扫描用）：`payload LIKE` 匹配不上索引，行数决定成本——
    // 3.8 万条事件的会话全量扫要 0.7s（读 72MB payload）。稀有的工具先扫最近
    // 一段，命中就没必要翻全史。
    if (sinceId != null) {
      conds.push('id > ?');
      params.push(sinceId);
    }
    const rows = this.db
      .prepare(
        `SELECT e.* FROM hook_events e WHERE e.id IN (
           SELECT h.id FROM hook_events h INDEXED BY idx_hook_events_tool_head
           WHERE ${conds.join(' AND ')}
           ORDER BY h.id DESC LIMIT ?
         ) ORDER BY e.id DESC`,
      )
      .all(...params, limit);
    return rows.map((row) => toHookEvent(row));
  }

  /** 按统一时间线游标取阻塞工具事件的 PostToolUse 行（作答回显源，分页不截历史）。 */
  listByToolsInTime(opts: {
    sessionId: string;
    tools: readonly string[];
    needle: string | null;
    before?: ToolEchoBound;
    after?: ToolEchoBound;
    limit: number;
    order: 'asc' | 'desc';
  }): HookEventRow[] {
    if (opts.tools.length === 0) return [];
    const conds = [
      'session_id = ?',
      "event_type = 'PostToolUse'",
      `(${opts.tools.map(() => 'substr(payload, 1, 256) LIKE ?').join(' OR ')})`,
    ];
    const params: Array<string | number> = [
      opts.sessionId,
      ...opts.tools.map((t) => `%"toolName":"${t}"%`),
    ];
    if (opts.needle) {
      conds.push('substr(payload, 1, 8192) LIKE ?');
      params.push(`%${opts.needle}%`);
    }
    const pushBound = (b: ToolEchoBound, dir: 'before' | 'after'): void => {
      if (!b.includeSameTime) {
        conds.push(`created_at ${dir === 'before' ? '<' : '>'} ?`);
        params.push(b.at);
        return;
      }
      if (!b.idBound) {
        conds.push(`created_at ${dir === 'before' ? '<=' : '>='} ?`);
        params.push(b.at);
        return;
      }
      const idOp = b.idBound.above ? '>=' : '<=';
      conds.push(
        `created_at ${dir === 'before' ? '<=' : '>='} ?`,
        `(created_at ${dir === 'before' ? '<' : '>'} ? OR (created_at = ? AND id ${idOp} ?))`,
      );
      params.push(b.at, b.at, b.at, b.idBound.id);
    };
    if (opts.before) pushBound(opts.before, 'before');
    if (opts.after) pushBound(opts.after, 'after');
    const dir = opts.order === 'asc' ? 'ASC' : 'DESC';
    const rows = this.db
      .prepare(
        `SELECT e.* FROM hook_events e WHERE e.id IN (
           SELECT h.id FROM hook_events h INDEXED BY idx_hook_events_tool_head
           WHERE ${conds.join(' AND ')}
           ORDER BY h.created_at ${dir}, h.id ${dir} LIMIT ?
         ) ORDER BY e.created_at ${dir}, e.id ${dir}`,
      )
      .all(...params, Math.max(1, Math.floor(opts.limit))) as Array<Record<string, unknown>>;
    return rows.map((row) => toHookEvent(row));
  }

  /** 只取最新一条事件的窄投影（只看 source / event 类型，不搬运整行 payload）。 */
  latestMetaBySession(
    sessionId: string,
    types?: readonly string[],
  ): { id: number; source: string; eventType: string } | null {
    const conds = ['session_id = ?'];
    const params: (string | number)[] = [sessionId];
    if (types?.length) {
      conds.push(`event_type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
    const row = this.db
      .prepare(
        `SELECT id, source, event_type AS eventType FROM hook_events WHERE ${conds.join(' AND ')} ORDER BY id DESC LIMIT 1`,
      )
      .get(...params) as { id: number; source: string; eventType: string } | undefined;
    return row ? { id: Number(row.id), source: row.source, eventType: row.eventType } : null;
  }

  /** `types` 非空只取这些事件类型（对话视图按开/闭轮类型翻页，不拉整条事件链）；
   *  afterId = 增量游标（只取该 id 之后——访客增量拍按游标取，不整窗重发）。 */
  listBySession(
    sessionId: string,
    limit = 300,
    beforeId?: number,
    types?: readonly string[],
    afterId?: number,
  ): HookEventRow[] {
    const conds = ['session_id = ?'];
    const params: (string | number)[] = [sessionId];
    if (beforeId != null) {
      conds.push('id < ?');
      params.push(beforeId);
    }
    if (afterId != null) {
      conds.push('id > ?');
      params.push(afterId);
    }
    if (types?.length) {
      conds.push(`event_type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
    const rows = this.db
      .prepare(`SELECT * FROM hook_events WHERE ${conds.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit);
    return rows.map((row) => toHookEvent(row)).reverse();
  }

  /** 多类型各取最新一条再比 id：走 (session_id, event_type, id) 索引，避免 IN 扫整会话事件。 */
  latestBySessionTypes(sessionId: string, types: readonly string[]): HookEventRow | null {
    if (types.length === 0) return null;
    const stmt = this.db.prepare(
      'SELECT * FROM hook_events WHERE session_id = ? AND event_type = ? ORDER BY id DESC LIMIT 1',
    );
    let best: HookEventRow | null = null;
    for (const type of types) {
      const row = stmt.get(sessionId, type) as Record<string, unknown> | undefined;
      if (!row) continue;
      const event = toHookEvent(row);
      if (!best || event.id > best.id) best = event;
    }
    return best;
  }

  /** 某会话时间窗内的工具事件（Pre/PostToolUse，预览工具归属判定用，走时间索引）。 */
  listToolEventsBetween(sessionId: string, fromIso: string, toIso: string, limit = 50): HookEventRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM hook_events WHERE session_id = ? AND event_type IN ('PreToolUse', 'PostToolUse') AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT ?`,
      )
      .all(sessionId, fromIso, toIso, limit);
    return rows.map((row) => toHookEvent(row));
  }

  /**
   * 对话类事件按统一游标读（开轮/闭轮/压缩收尾，条件与 web conversationOf 同口径）。
   * 按事件类型逐类走 (session_id, event_type, id) 索引取行再合并排序：单条 OR
   * 谓词 + ORDER BY created_at 会走项目索引扫整项目历史（大项目单页 20s+）。
   * 游标 rank = 0（hook）时用 (created_at, id) 精确界；rank > 0（answer/command 同刻
   * 排在其后）时 hook 同刻整体归前/后一侧，避免大量同刻 hook 把 LIMIT 撑满后丢页。
   */
  listConversationByTime(opts: {
    projectId: number;
    sessionId: string;
    before?: ConversationTimeBound;
    after?: ConversationTimeBound;
    limit: number;
    order: 'asc' | 'desc';
  }): HookEventRow[] {
    const bounds: string[] = [];
    const boundParams: Array<string | number> = [];
    if (opts.before) {
      const b = opts.before;
      if (b.rank === 0 && b.hookId != null) {
        bounds.push('e.created_at <= ?', '(e.created_at < ? OR (e.created_at = ? AND e.id < ?))');
        boundParams.push(b.at, b.at, b.at, b.hookId);
      } else {
        bounds.push('e.created_at <= ?');
        boundParams.push(b.at);
      }
    }
    if (opts.after) {
      const a = opts.after;
      if (a.rank === 0 && a.hookId != null) {
        bounds.push('e.created_at >= ?', '(e.created_at > ? OR (e.created_at = ? AND e.id > ?))');
        boundParams.push(a.at, a.at, a.at, a.hookId);
      } else {
        bounds.push('e.created_at > ?');
        boundParams.push(a.at);
      }
    }
    const limit = Math.max(1, Math.floor(opts.limit));
    const dir = opts.order === 'asc' ? 'ASC' : 'DESC';
    const boundSql = bounds.length > 0 ? ` AND ${bounds.join(' AND ')}` : '';
    const byId = new Map<number, HookEventRow>();
    for (const { type, cond } of conversationEventSpecs()) {
      const rows = this.db
        .prepare(
          `SELECT e.* FROM hook_events e INDEXED BY idx_hook_events_session_type_time
           WHERE e.project_id = ? AND e.session_id = ? AND e.event_type = ?${boundSql}
             AND (${cond('e')})
           ORDER BY e.created_at ${dir}, e.id ${dir} LIMIT ?`,
        )
        .all(opts.projectId, opts.sessionId, type, ...boundParams, limit) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const event = toHookEvent(row);
        byId.set(event.id, event);
      }
    }
    return [...byId.values()]
      .sort((a, b) => {
        const order = a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id;
        return opts.order === 'asc' ? order : -order;
      })
      .slice(0, limit);
  }

  /**
   * 全局搜索的聊天记录路：对话类事件（HARNESS_LIFECYCLE 的 open + close 全族，
   * 不散写事件名）的正文键（UPS = raw.prompt，Stop 族 = raw.last_assistant_message）
   * 做 LIKE——event_type 先走 idx_hook_events_type 收窄（对话类只占全库约 2%），
   * json_extract 精确提键（不扫 cwd/transcriptPath 等非正文键）。
   * `ORDER BY id DESC` 倒序早停：最新对话优先，凑满 limit 即停。
   */
  searchConversationTexts(q: string, limit: number): ConversationTextHit[] {
    const types = new Set<string>();
    for (const l of Object.values(HARNESS_LIFECYCLE)) {
      types.add(l.open);
      for (const t of l.close) types.add(t);
    }
    const typeList = [...types].map((t) => `'${t}'`).join(',');
    const needle = likeEscape(q);
    // 联邦 caller 范围（ALS）：空集产 AND 0，无上下文产空片段
    const scope = scopeProjectsFilter('project_id');
    const rows = this.db
      .prepare(
        `SELECT id, project_id, source, event_type, session_id, payload, created_at
         FROM hook_events
         WHERE event_type IN (${typeList})
           AND (COALESCE(json_extract(payload, '$.raw.prompt'), '') LIKE '%' || ? || '%' ESCAPE '\\'
            OR COALESCE(json_extract(payload, '$.raw.last_assistant_message'), '') LIKE '%' || ? || '%' ESCAPE '\\')${scope.sql}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(needle, needle, ...scope.params, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const payload = JSON.parse(String(row.payload)) as {
        raw?: { prompt?: unknown; last_assistant_message?: unknown };
      };
      const text = strOf(payload.raw?.prompt) ?? strOf(payload.raw?.last_assistant_message) ?? '';
      return {
        eventId: Number(row.id),
        projectId: Number(row.project_id),
        source: String(row.source),
        eventType: String(row.event_type),
        sessionId: row.session_id == null ? null : String(row.session_id),
        at: String(row.created_at),
        text,
      };
    });
  }

  /**
   * 全局搜索聊天记录路的 SQL 兜底（转录 rg 不可用时）：terms/excludes/项目/会话
   * 过滤全部下推 SQL，先过滤再 LIMIT，避免「先取最新 N 条再筛」漏结果。
   */
  searchConversationTextsPaged(opts: {
    terms: readonly string[];
    excludes: readonly string[];
    projectIds: ReadonlySet<number> | null;
    sessionIds: ReadonlySet<string> | null;
    limit: number;
  }): ConversationTextHit[] {
    const types = new Set<string>();
    for (const l of Object.values(HARNESS_LIFECYCLE)) {
      types.add(l.open);
      for (const t of l.close) types.add(t);
    }
    const typeList = [...types].map((t) => `'${t}'`).join(',');
    const conds: string[] = [`event_type IN (${typeList})`];
    const params: Array<string | number> = [];
    for (const term of opts.terms) {
      const like = likeEscape(term);
      conds.push(
        `(COALESCE(json_extract(payload, '$.raw.prompt'), '') LIKE '%' || ? || '%' ESCAPE '\\'
          OR COALESCE(json_extract(payload, '$.raw.last_assistant_message'), '') LIKE '%' || ? || '%' ESCAPE '\\')`,
      );
      params.push(like, like);
    }
    for (const ex of opts.excludes) {
      const like = likeEscape(ex);
      conds.push(
        `NOT (COALESCE(json_extract(payload, '$.raw.prompt'), '') LIKE '%' || ? || '%' ESCAPE '\\'
          OR COALESCE(json_extract(payload, '$.raw.last_assistant_message'), '') LIKE '%' || ? || '%' ESCAPE '\\')`,
      );
      params.push(like, like);
    }
    if (opts.projectIds) {
      if (opts.projectIds.size === 0) return [];
      const arr = [...opts.projectIds];
      conds.push(`project_id IN (${arr.map(() => '?').join(',')})`);
      params.push(...arr);
    }
    if (opts.sessionIds) {
      if (opts.sessionIds.size === 0) return [];
      const arr = [...opts.sessionIds];
      conds.push(`session_id IN (${arr.map(() => '?').join(',')})`);
      params.push(...arr);
    }
    const scope = scopeProjectsFilter('project_id');
    const rows = this.db
      .prepare(
        `SELECT id, project_id, source, event_type, session_id, payload, created_at
         FROM hook_events
         WHERE ${conds.join(' AND ')}${scope.sql}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(...params, ...scope.params, opts.limit) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const payload = JSON.parse(String(row.payload)) as {
        raw?: { prompt?: unknown; last_assistant_message?: unknown };
      };
      const text = strOf(payload.raw?.prompt) ?? strOf(payload.raw?.last_assistant_message) ?? '';
      return {
        eventId: Number(row.id),
        projectId: Number(row.project_id),
        source: String(row.source),
        eventType: String(row.event_type),
        sessionId: row.session_id == null ? null : String(row.session_id),
        at: String(row.created_at),
        text,
      };
    });
  }

  /** 批量取各会话最新一条事件的 source（搜索消息路补 harness，避免逐会话查询）。 */
  latestSourcesBySessionIds(sessionIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    const ids = [...new Set(sessionIds)];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db
        .prepare(
          `SELECT session_id, source FROM hook_events
           WHERE id IN (
             SELECT MAX(id) FROM hook_events
             WHERE session_id IN (${chunk.map(() => '?').join(',')})
             GROUP BY session_id
           )`,
        )
        .all(...chunk) as Array<{ session_id: string | null; source: string }>;
      for (const row of rows) {
        if (row.session_id != null) out.set(String(row.session_id), String(row.source));
      }
    }
    return out;
  }

  /**
   * 对话正文里含 needle 的全部文本（渲染块引用收集用）：事件类型与正文键同
   * searchConversationTexts，但不限条数、不排序——要的是「历史上提到过的每一个
   * 引用」。
   */
  conversationTextsContaining(needle: string): string[] {
    const types = new Set<string>();
    for (const l of Object.values(HARNESS_LIFECYCLE)) {
      types.add(l.open);
      for (const t of l.close) types.add(t);
    }
    const typeList = [...types].map((t) => `'${t}'`).join(',');
    const like = likeEscape(needle);
    const scope = scopeProjectsFilter('project_id');
    const rows = this.db
      .prepare(
        `SELECT payload FROM hook_events
         WHERE event_type IN (${typeList})
           AND (COALESCE(json_extract(payload, '$.raw.prompt'), '') LIKE '%' || ? || '%' ESCAPE '\\'
            OR COALESCE(json_extract(payload, '$.raw.last_assistant_message'), '') LIKE '%' || ? || '%' ESCAPE '\\')${scope.sql}`,
      )
      .all(like, like, ...scope.params) as Array<{ payload: unknown }>;
    const out: string[] = [];
    for (const row of rows) {
      const payload = JSON.parse(String(row.payload)) as {
        raw?: { prompt?: unknown; last_assistant_message?: unknown };
      };
      const text = strOf(payload.raw?.prompt) ?? strOf(payload.raw?.last_assistant_message);
      if (text) out.push(text);
    }
    return out;
  }

  /**
   * 该会话的对话正文（prompt + 最终回复）里是否出现过 `needle`（LIKE 子串）。
   * 气泡富预览的证据闸：项目外文件的字节要读进 dashboard 渲染，前提是「这轮
   * 对话确实提到过它」——泄露面收敛到对话已暴露的内容。子串级命中即可（服务端
   * 再做归一变体匹配），false = 全会话正文没这条串。
   */
  sessionTextContains(sessionId: string, needle: string): boolean {
    if (!needle) return false;
    const types = new Set<string>();
    for (const l of Object.values(HARNESS_LIFECYCLE)) {
      types.add(l.open);
      for (const t of l.close) types.add(t);
    }
    const typeList = [...types].map((t) => `'${t}'`).join(',');
    const like = likeEscape(needle);
    const rows = this.db
      .prepare(
        `SELECT 1 FROM hook_events
         WHERE session_id = ? AND event_type IN (${typeList})
           AND (COALESCE(json_extract(payload, '$.raw.prompt'), '') LIKE '%' || ? || '%' ESCAPE '\\'
            OR COALESCE(json_extract(payload, '$.raw.last_assistant_message'), '') LIKE '%' || ? || '%' ESCAPE '\\')
         LIMIT 1`,
      )
      .get(sessionId, like, like);
    return rows != null;
  }

  /**
   * 最近登记住的转录路径（全局搜索 rg 路的文件清单）：daemon 重启后探针内存账
   * 是空的——rg 文件清单从库上捞最近带 transcriptPath 的事件，同会话取最新一条。
   */
  recentTranscriptPaths(limit = 200): Array<{ sessionId: string; path: string }> {
    const rows = this.db
      .prepare(
        `SELECT session_id, payload FROM hook_events
         WHERE payload LIKE '%transcriptPath%' AND session_id IS NOT NULL
         ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Array<{ session_id: string | null; payload: string }>;
    const out = new Map<string, string>();
    for (const row of rows) {
      if (row.session_id == null || out.has(row.session_id)) continue;
      try {
        const path = (JSON.parse(row.payload) as { transcriptPath?: unknown }).transcriptPath;
        if (typeof path === 'string' && path) out.set(row.session_id, path);
      } catch {
        // 坏载荷跳过
      }
    }
    return [...out].map(([sessionId, path]) => ({ sessionId, path }));
  }
}

/** 一条聊天正文命中（全文随行带；命中窗口由路由层截）。 */

export interface ConversationTextHit {
  eventId: number;
  projectId: number;
  source: string;
  eventType: string;
  sessionId: string | null;
  at: string;
  text: string;
}

/** LIKE 通配符转义（`%`/`_`/`\`），配 `ESCAPE '\'` 使用。 */
function likeEscape(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function strOf(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** 载荷里的用户消息正文（`raw.prompt`）；缺失、非字符串或坏载荷按空串（与回执闸
 *  拿不到正文时的口径一致）。 */
function promptOf(payload: string): string {
  try {
    const prompt = (JSON.parse(payload) as { raw?: { prompt?: unknown } }).raw?.prompt;
    return typeof prompt === 'string' ? prompt : '';
  } catch {
    return '';
  }
}

function toHookEvent(row: Record<string, unknown>): HookEventRow {
  return {
    id: Number(row.id),
    projectId: Number(row.project_id),
    source: String(row.source),
    eventType: String(row.event_type),
    sessionId: row.session_id == null ? null : String(row.session_id),
    payload: String(row.payload),
    createdAt: String(row.created_at),
  };
}
