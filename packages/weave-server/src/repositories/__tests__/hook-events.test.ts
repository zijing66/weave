import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { promptHashOf } from '../../hooks/delivery/ack-gate.js';
import { HookEventRepository } from '../hook-events.js';
import { ProjectRepository } from '../projects.js';
import { SessionRepository } from '../sessions.js';

/** 仪表盘读侧的轻查询：总数 / 某时刻以来计数 / 回填用的逐秒分布。 */

const db = (): DatabaseSync => openDatabase(':memory:');

/** 事件表对 projects 有外键：先登记项目（拿真实 id）。 */
const projectIds = (d: DatabaseSync, paths: string[]): number[] =>
  paths.map((path) => new ProjectRepository(d).register({ path, name: path, token: 't', source: 'init' }).id);

function insertAt(repo: HookEventRepository, projectId: number, createdAt: string): void {
  repo.insert({ projectId, source: 'claude', eventType: 'PostToolUse', sessionId: 's1', payload: '{}', createdAt });
}

describe('hook_event_stats', () => {
  it('插入/批量插入/删除后会话计数与最大事件 id 同步', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const sessions = new SessionRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      sessions.touch('s1', p1!);
      const a = repo.insert({ projectId: p1!, source: 'claude', eventType: 'SessionStart', sessionId: 's1', payload: '{}' });
      const [b, c] = repo.insertMany([
        { projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId: 's1', payload: '{}' },
        { projectId: p1!, source: 'claude', eventType: 'Stop', sessionId: 's1', payload: '{}' },
      ]);
      const stat = () =>
        d.prepare('SELECT n, max_id FROM hook_event_stats WHERE session_id = ?').get('s1') as
          | { n: number; max_id: number }
          | undefined;
      expect(stat()).toEqual({ n: 3, max_id: c });
      expect(sessions.listWithCounts()[0]).toMatchObject({ eventCount: 3, lastEventType: 'Stop' });
      d.prepare('DELETE FROM hook_events WHERE id = ?').run(c);
      expect(stat()).toEqual({ n: 2, max_id: b });
      expect(sessions.listWithCounts()[0]).toMatchObject({ eventCount: 2, lastEventType: 'UserPromptSubmit' });
      d.prepare('DELETE FROM hook_events WHERE id IN (?, ?)').run(a, b!);
      expect(stat()).toBeUndefined();
      expect(sessions.listWithCounts()[0]).toMatchObject({ eventCount: 0, lastEventType: null });
      expect(d.prepare('SELECT 1 AS x FROM hook_event_stats WHERE session_id = ?').get('s1')).toBeUndefined();
    } finally {
      d.close();
    }
  });
});

describe('dashboard queries', () => {
  it('总数、时间窗计数与逐秒分布（跨项目合并）', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1, p2] = projectIds(d, ['/p1', '/p2']);
      const now = Date.now();
      const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
      insertAt(repo, p1!, at(5_000));
      insertAt(repo, p1!, at(4_000));
      insertAt(repo, p2!, at(1_000));
      insertAt(repo, p2!, at(2 * 86_400_000)); // 前天：进总数不进窗口

      expect(repo.countAll()).toBe(4);
      const since = at(60_000);
      expect(repo.countSince([p1!, p2!], since)).toBe(3);
      expect(repo.countSince([p1!], since)).toBe(2);

      const series = repo.seriesBySecond([p1!, p2!], since);
      expect(series.reduce((n, s) => n + s.n, 0)).toBe(3);
      for (const s of series) expect(s.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
      const keys = series.map((s) => s.at);
      expect([...keys].sort()).toEqual(keys);
    } finally {
      d.close();
    }
  });

  it('只统计给定项目的行（归档项目的事件不混进来）', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1, p9] = projectIds(d, ['/p1', '/p9']);
      const now = new Date(Date.now() - 3_000).toISOString();
      insertAt(repo, p1!, now);
      insertAt(repo, p9!, now);
      const since = new Date(Date.now() - 60_000).toISOString();
      expect(repo.countAll()).toBe(2); // 整表
      expect(repo.countSince([p1!], since)).toBe(1);
      expect(repo.seriesBySecond([p1!], since)).toHaveLength(1);
    } finally {
      d.close();
    }
  });
});

describe('searchConversationTexts（全局搜索的聊天记录路）', () => {
  const ups = (prompt: string): string =>
    JSON.stringify({ raw: { prompt, cwd: '/x', transcript_path: '/t' } });
  const stop = (summary: string): string =>
    JSON.stringify({ raw: { last_assistant_message: summary, cwd: '/x' } });

  it('UPS 正文与 Stop 总结都命中；非对话事件与非正文键不命中', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId: 's1', payload: ups('帮我写个编排图') });
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'Stop', sessionId: 's1', payload: stop('编排已画好,共三个节点') });
      // 工具事件:即使 payload 里别处(如 cwd)含词也不命中
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'PostToolUse', sessionId: 's1', payload: JSON.stringify({ raw: { cwd: '/编排' } }) });
      // 对话事件但正文不含词
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId: 's1', payload: ups('另一条') });

      const hits = repo.searchConversationTexts('编排', 20);
      expect(hits).toHaveLength(2);
      // 倒序:最新的 Stop 在前
      expect(hits[0]!.eventType).toBe('Stop');
      expect(hits[0]!.text).toBe('编排已画好,共三个节点');
      expect(hits[1]!.eventType).toBe('UserPromptSubmit');
      expect(hits[1]!.text).toBe('帮我写个编排图');
    } finally {
      d.close();
    }
  });

  it('事件集合随 HARNESS_LIFECYCLE 表(codex 的 TurnAborted 也算收尾)', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      repo.insert({ projectId: p1!, source: 'codex', eventType: 'TurnAborted', sessionId: 's2', payload: stop('被打断的总结提到编排') });
      expect(repo.searchConversationTexts('编排', 20)).toHaveLength(1);
    } finally {
      d.close();
    }
  });

  it('LIKE 通配符按字面匹配(%/_ 不当通配符)', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId: 's1', payload: ups('100% 完成') });
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId: 's1', payload: ups('100x 完成') });
      expect(repo.searchConversationTexts('%', 20)).toHaveLength(1);
      expect(repo.searchConversationTexts('%', 20)[0]!.text).toBe('100% 完成');
    } finally {
      d.close();
    }
  });

  it('limit 早停:倒序取最新的 N 条', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      for (let i = 0; i < 5; i++) {
        repo.insert({ projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId: 's1', payload: ups(`第${i}条提到关键词`) });
      }
      const hits = repo.searchConversationTexts('关键词', 3);
      expect(hits).toHaveLength(3);
      expect(hits[0]!.text).toBe('第4条提到关键词');
    } finally {
      d.close();
    }
  });
});

describe('listToolEventsBetween（会话预览工具归属时间窗）', () => {
  it('只取时间窗内的工具事件，不含其他事件类型', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      const ins = (eventType: string, createdAt: string) =>
        repo.insert({ projectId: p1!, source: 'claude', eventType, sessionId: 's1', payload: '{}', createdAt });
      const a = ins('PreToolUse', '2026-01-01T00:00:01.000Z');
      const b = ins('PostToolUse', '2026-01-01T00:00:02.000Z');
      ins('Stop', '2026-01-01T00:00:02.000Z');
      ins('PostToolUse', '2026-01-01T00:00:09.000Z');
      const rows = repo.listToolEventsBetween('s1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:05.000Z');
      expect(rows.map((r) => r.id).sort()).toEqual([a, b]);
    } finally {
      d.close();
    }
  });
});

describe('listByToolsInTime（作答回显按 created_at 索引范围扫）', () => {
  it('同刻游标按 id 精确分界，且查询走 session_type_time 索引不建临时排序', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      const at = '2026-01-01T00:00:01.000Z';
      const payload = JSON.stringify({ toolName: 'AskUserQuestion', toolResponse: { answers: { q: 'a' } } });
      const a = repo.insert({ projectId: p1!, source: 'claude', eventType: 'PostToolUse', sessionId: 's1', payload, createdAt: at });
      const b = repo.insert({ projectId: p1!, source: 'claude', eventType: 'PostToolUse', sessionId: 's1', payload, createdAt: at });

      const after = repo.listByToolsInTime({
        sessionId: 's1',
        tools: ['AskUserQuestion'],
        needle: null,
        after: { at, includeSameTime: true, idBound: { id: a, above: true } },
        limit: 10,
        order: 'asc',
      });
      expect(after.map((row) => row.id)).toEqual([a, b]);
      const afterNext = repo.listByToolsInTime({
        sessionId: 's1',
        tools: ['AskUserQuestion'],
        needle: null,
        after: { at, includeSameTime: true, idBound: { id: b, above: true } },
        limit: 10,
        order: 'asc',
      });
      expect(afterNext.map((row) => row.id)).toEqual([b]);
      const before = repo.listByToolsInTime({
        sessionId: 's1',
        tools: ['AskUserQuestion'],
        needle: null,
        before: { at, includeSameTime: true, idBound: { id: a, above: false } },
        limit: 10,
        order: 'desc',
      });
      expect(before.map((row) => row.id)).toEqual([a]);

      const plans = [
        d
          .prepare(
            `EXPLAIN QUERY PLAN SELECT e.* FROM hook_events e INDEXED BY idx_hook_events_session_type_time
             WHERE e.project_id = ? AND e.session_id = ? AND e.event_type = ?
               AND e.created_at >= ? AND (e.created_at > ? OR (e.created_at = ? AND e.id > ?))
             ORDER BY e.created_at ASC, e.id ASC LIMIT ?`,
          )
          .all(p1!, 's1', 'Stop', at, at, at, a, 10),
        d
          .prepare(
            `EXPLAIN QUERY PLAN SELECT * FROM hook_events INDEXED BY idx_hook_events_session_type_time
             WHERE session_id = ? AND event_type = ? AND (substr(payload, 1, 256) LIKE ?)
               AND created_at >= ? AND (created_at > ? OR (created_at = ? AND id > ?))
             ORDER BY created_at ASC, id ASC LIMIT ?`,
          )
          .all('s1', 'PostToolUse', '%"toolName":"AskUserQuestion"%', at, at, at, a, 10),
      ];
      for (const plan of plans) {
        const detail = plan.map((row) => String((row as { detail?: unknown }).detail ?? '')).join('\n');
        expect(detail).toContain('idx_hook_events_session_type_time');
        expect(detail).not.toContain('TEMP B-TREE');
      }
    } finally {
      d.close();
    }
  });
});

describe('listConversationByTime（统一时间线按事件类型走会话索引）', () => {
  it('按 created_at/id 排序、只取对话类事件、支持游标与项目过滤', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1, p2] = projectIds(d, ['/p1', '/p2']);
      const put = (projectId: number, sessionId: string, eventType: string, payload: unknown, at: string): number =>
        repo.insert({ projectId, source: 'claude', eventType, sessionId, payload: JSON.stringify(payload), createdAt: at });
      put(p1!, 's1', 'UserPromptSubmit', { raw: { prompt: 'first' } }, '2026-01-01T00:00:01.000Z');
      put(p1!, 's1', 'PostToolUse', { toolName: 'Read' }, '2026-01-01T00:00:02.000Z');
      const stop = put(p1!, 's1', 'Stop', { raw: { last_assistant_message: 'done' } }, '2026-01-01T00:00:03.000Z');
      put(p1!, 's1', 'Stop', { raw: { last_assistant_message: '' } }, '2026-01-01T00:00:04.000Z');
      put(p1!, 's2', 'UserPromptSubmit', { raw: { prompt: 'other session' } }, '2026-01-01T00:00:05.000Z');

      const newest = repo.listConversationByTime({
        projectId: p1!,
        sessionId: 's1',
        limit: 10,
        order: 'desc',
      });
      expect(newest.map((row) => row.eventType)).toEqual(['Stop', 'UserPromptSubmit']);
      expect(newest[0]!.id).toBe(stop);

      const older = repo.listConversationByTime({
        projectId: p1!,
        sessionId: 's1',
        before: { at: '2026-01-01T00:00:03.000Z', rank: 0, hookId: stop },
        limit: 10,
        order: 'desc',
      });
      expect(older.map((row) => row.eventType)).toEqual(['UserPromptSubmit']);
      expect(repo.listConversationByTime({
        projectId: p2!,
        sessionId: 's1',
        limit: 10,
        order: 'desc',
      })).toEqual([]);
    } finally {
      d.close();
    }
  });
});

describe('lastMainEventAtOfMany（逐会话取最新非子代理收尾事件）', () => {
  it('排除 SubagentStop，按会话各自返回最新主事件时刻', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const sessions = new SessionRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      sessions.touch('s1', p1!);
      sessions.touch('s2', p1!);
      const ups = repo.insert({
        projectId: p1!,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's1',
        payload: '{}',
        createdAt: '2026-01-01T00:00:01.000Z',
      });
      const stop = repo.insert({
        projectId: p1!,
        source: 'claude',
        eventType: 'Stop',
        sessionId: 's1',
        payload: '{}',
        createdAt: '2026-01-01T00:00:02.000Z',
      });
      repo.insert({
        projectId: p1!,
        source: 'claude',
        eventType: 'SubagentStop',
        sessionId: 's1',
        payload: '{}',
        createdAt: '2026-01-01T00:00:03.000Z',
      });
      repo.insert({
        projectId: p1!,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's2',
        payload: '{}',
        createdAt: '2026-01-01T00:00:04.000Z',
      });
      expect(sessions.lastMainEventAtOfMany(['s1', 's2', 'missing'])).toEqual({
        s1: '2026-01-01T00:00:02.000Z',
        s2: '2026-01-01T00:00:04.000Z',
      });
      expect(ups).toBeLessThan(stop);
    } finally {
      d.close();
    }
  });
});

describe('prompt_hash（开轮事件正文剔除宿主生成文本后的 hash，投递重发的快路径）', () => {
  const ups = (prompt: string): string => JSON.stringify({ raw: { prompt } });
  const hashOf = (d: DatabaseSync, id: number): string | null =>
    (d.prepare('SELECT prompt_hash AS h FROM hook_events WHERE id = ?').get(id) as { h: string | null }).h;

  it('开轮事件入库即算（单条与批量同一口径），其余事件不记', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      const single = repo.insert({
        projectId: p1!,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's1',
        payload: ups('[Image #1] 帮我看看\n<pasted_content id="a">\n这份\n</pasted_content id="a">\n<cross-session-message>文档</cross-session-message>'),
      });
      const [empty, stop] = repo.insertMany([
        { projectId: p1!, source: 'codex', eventType: 'UserPromptSubmit', sessionId: 's2', payload: '{}' },
        { projectId: p1!, source: 'claude', eventType: 'Stop', sessionId: 's1', payload: ups('收尾事件带 prompt 键也不记') },
      ]);
      expect(hashOf(d, single)).toBe(promptHashOf('帮我看看 这份 文档'));
      expect(hashOf(d, empty!)).toBe(promptHashOf(''));
      expect(hashOf(d, stop!)).toBeNull();
    } finally {
      d.close();
    }
  });

  it('折叠标记嵌在正文中间：宿主在标记两侧塞的换行不算正文，与发送侧原文同一个 hash', () => {
    const sent = '前半段手敲的粘贴进来的内容后半段手敲的';
    const recorded =
      '前半段手敲的\n\n<pasted_content id="05ec">\n粘贴进来的内容\n</pasted_content id="05ec">\n\n后半段手敲的';
    expect(promptHashOf(recorded)).toBe(promptHashOf(sent));
  });

  it('findPromptHashSince / listPromptsSince：只看同一会话、某时刻之后的开轮事件', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
      const put = (sessionId: string, prompt: string, msAgo: number) =>
        repo.insert({ projectId: p1!, source: 'claude', eventType: 'UserPromptSubmit', sessionId, payload: ups(prompt), createdAt: at(msAgo) });
      put('s1', 'same words', 90_000); // 早于发送时刻：是上一条同文案消息的回执
      const mine = put('s1', 'same words', 10_000);
      put('s2', 'same words', 10_000); // 别的会话
      const later = put('s1', 'later prompt', 5_000);

      const since = at(60_000);
      expect(repo.findPromptHashSince('s1', promptHashOf('same words'), since)).toBe(mine);
      expect(repo.findPromptHashSince('s1', promptHashOf('other words'), since)).toBeNull();
      expect(repo.findPromptHashSince('s2', promptHashOf('same words'), since)).not.toBe(mine);
      expect(repo.listPromptsSince('s1', since)).toEqual([
        { id: mine, prompt: 'same words' },
        { id: later, prompt: 'later prompt' },
      ]);
      expect(repo.listPromptsSince('s1', since, 1)).toEqual([{ id: mine, prompt: 'same words' }]);
    } finally {
      d.close();
    }
  });

  it('backfillPromptHash：升级前入库的开轮事件分批补算，其余事件不动，重复跑不再有活', async () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      // 升级前的存量行：没有 hash 列的写法直接落库（跨过 500 一批的边界）
      const legacy = d.prepare(
        `INSERT INTO hook_events (project_id, source, event_type, session_id, payload, created_at)
         VALUES (?, 'claude', ?, 's1', ?, '2026-01-01T00:00:00.000Z')`,
      );
      d.exec('BEGIN');
      for (let i = 0; i < 1_200; i++) legacy.run(p1, 'UserPromptSubmit', ups(`legacy ${i}`));
      legacy.run(p1, 'Stop', ups('收尾事件'));
      d.exec('COMMIT');
      const first = d.prepare('SELECT MIN(id) AS n FROM hook_events').get() as { n: number };

      expect(await repo.backfillPromptHash()).toBe(1_200);
      expect(hashOf(d, first.n)).toBe(promptHashOf('legacy 0'));
      expect(hashOf(d, first.n + 1_199)).toBe(promptHashOf('legacy 1199'));
      expect(hashOf(d, first.n + 1_200)).toBeNull();
      expect(await repo.backfillPromptHash()).toBe(0);
    } finally {
      d.close();
    }
  });
});

describe('latestBySessionTypes', () => {
  it('多类型各取最新一条再取 id 最大者（同会话跨类型顺序不乱）', () => {
    const d = db();
    try {
      const repo = new HookEventRepository(d);
      const [p1] = projectIds(d, ['/p1']);
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'SessionStart', sessionId: 's1', payload: '{"n":1}' });
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'PostModelSwitch', sessionId: 's1', payload: '{"n":2}' });
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'SessionStart', sessionId: 's1', payload: '{"n":3}' });
      repo.insert({ projectId: p1!, source: 'claude', eventType: 'Stop', sessionId: 's1', payload: '{"n":4}' });
      expect(repo.latestBySessionTypes('s1', ['PostModelSwitch', 'SessionStart'])?.payload).toBe('{"n":3}');
      expect(repo.latestBySessionTypes('s1', [])).toBeNull();
    } finally {
      d.close();
    }
  });
});

describe('SessionRepository 列表不设行数上限', () => {
  it('超过 200 行时全部返回（最老的会话不因上限消失）', () => {
    const d = db();
    try {
      const [p1] = projectIds(d, ['/p1']);
      const sessions = new SessionRepository(d);
      for (let i = 0; i < 205; i += 1) {
        sessions.touch(`s${String(i).padStart(3, '0')}`, p1!, new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString());
      }
      expect(sessions.list()).toHaveLength(205);
      const rows = sessions.listWithCounts(p1);
      expect(rows).toHaveLength(205);
      expect(rows[0]!.sessionId).toBe('s204');
      expect(rows.at(-1)!.sessionId).toBe('s000');
    } finally {
      d.close();
    }
  });
});
