import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { SessionArtifactsService } from '../session-artifacts.js';

describe('SessionArtifactsService', () => {
  let db: DatabaseSync;
  let dir: string;
  let outside: string;
  let projectId: number;
  let projects: ProjectRepository;
  let sessions: SessionRepository;
  let service: SessionArtifactsService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'weave-artifacts-svc-'));
    outside = mkdtempSync(join(tmpdir(), 'weave-artifacts-out-'));
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    sessions = new SessionRepository(db);
    projectId = projects.register({ path: dir, name: 'p', token: 't', source: 'init' }).id;
    sessions.touch('s1', projectId);
    service = new SessionArtifactsService({
      db,
      events: { listBySession: () => [] } as never,
      projects,
      sessions,
      transcriptPathOf: () => join(dir, 'transcript.jsonl'),
      hooksDir: join(dir, 'hooks'),
    });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  function writeTranscript(lines: unknown[]): string {
    const file = join(dir, 'transcript.jsonl');
    writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    return file;
  }

  async function primeWatermark(extensions: string[]): Promise<void> {
    writeFileSync(join(dir, 'transcript.jsonl'), '');
    await service.refresh({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions,
    });
  }

  it('写入工具产出按项目内外分类，非项目外旧文件过滤，缺失写入转历史', async () => {
    await primeWatermark(['md', 'pdf']);
    const inside = join(dir, 'report.md');
    const ext = join(outside, 'spec.pdf');
    const old = join(dir, 'input.md');
    writeFileSync(inside, '# report');
    writeFileSync(ext, '%PDF');
    writeFileSync(old, '# old');
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(old, past, past);
    writeTranscript([
      {
        type: 'assistant',
        timestamp: '2026-12-29T00:00:00.000Z',
        message: {
          content: [
            { type: 'tool_use', id: 'a', name: 'Write', input: { file_path: inside } },
            { type: 'tool_use', id: 'b', name: 'Write', input: { file_path: ext } },
            { type: 'tool_use', id: 'c', name: 'Write', input: { file_path: join(dir, 'gone.md') } },
            { type: 'text', text: `输入 ${old}` },
          ],
        },
      },
    ]);
    await service.refresh({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md', 'pdf'],
    });
    const list = service.list({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md', 'pdf'],
    });
    expect(list.supported).toBe(true);
    const active = list.items.filter((i) => i.status === 'active');
    expect(active.map((i) => i.path).sort()).toEqual([inside, ext].sort());
    expect(active.find((i) => i.path === inside)?.scope).toBe('project');
    expect(active.find((i) => i.path === ext)?.scope).toBe('external');
    expect(active.some((i) => i.path === old)).toBe(false);
    expect(list.historyCount).toBe(1);
    const withHistory = service.list({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md', 'pdf'],
      includeHistory: true,
    });
    expect(withHistory.items.some((i) => i.path === join(dir, 'gone.md') && i.status === 'archived')).toBe(true);
  });

  it('按扩展名过滤、记录历史事件与详情', async () => {
    await primeWatermark(['md']);
    const md = join(dir, 'a.md');
    const txt = join(dir, 'a.txt');
    writeFileSync(md, 'x');
    writeFileSync(txt, 'y');
    writeTranscript([
      {
        type: 'assistant',
        timestamp: '2026-12-29T00:00:00.000Z',
        message: {
          content: [
            { type: 'tool_use', id: 'a', name: 'Write', input: { file_path: md } },
            { type: 'tool_use', id: 'b', name: 'Write', input: { file_path: txt } },
          ],
        },
      },
    ]);
    await service.refresh({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md'],
    });
    const item = service.list({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md'],
    }).items[0]!;
    expect(item.name).toBe('a.md');
    const detail = service.detail('s1', item.artifactId)!;
    expect(detail.events.length).toBeGreaterThan(0);
    expect(detail.events[0]?.action).toBe('created');
    expect(detail.events[0]?.sourceKind).toBe('write');
  });

  it('按 events.retentionDays 清理过期历史与事件，在架产物保留', () => {
    const now = new Date().toISOString();
    const old = new Date(2000, 0, 1).toISOString();
    const insert = db.prepare(
      `INSERT INTO session_artifacts
         (session_id, artifact_id, path, scope, ext, name, status, size_bytes, mtime,
          first_seen_at, last_seen_at, last_source_kind, last_source_summary)
       VALUES ('s1', ?, ?, 'project', 'md', ?, ?, 1, ?, ?, ?, 'write', '')`,
    );
    insert.run('active-old', join(dir, 'a.md'), 'a.md', 'active', old, old, old);
    insert.run('archived-old', join(dir, 'b.md'), 'b.md', 'archived', old, old, old);
    insert.run('archived-new', join(dir, 'c.md'), 'c.md', 'archived', now, now, now);
    const ev = db.prepare(
      `INSERT INTO session_artifact_events (session_id, artifact_id, at, action, source_kind, tool_name, snippet, size_bytes, signature)
       VALUES ('s1', ?, ?, 'created', 'write', 'Write', '', 1, ?)`,
    );
    ev.run('active-old', old, 'sig-old');
    ev.run('active-old', now, 'sig-new');
    // 依赖声明保留期 daily 节流：重置后当天首轮执行
    service.resetPrune();
    expect(service.pruneExpired()).toBeGreaterThan(0);
    const rows = db
      .prepare('SELECT artifact_id, status FROM session_artifacts ORDER BY artifact_id')
      .all() as Array<{ artifact_id: string; status: string }>;
    expect(rows.map((r) => r.artifact_id)).toEqual(['active-old', 'archived-new']);
    const events = db.prepare('SELECT signature FROM session_artifact_events').all() as Array<{ signature: string }>;
    expect(events.map((e) => e.signature)).toEqual(['sig-new']);
  });

  it('无水位时跳过既有转录，只扫之后新增的行', async () => {
    const old = join(dir, 'old.md');
    const fresh = join(dir, 'fresh.md');
    writeFileSync(old, 'old');
    writeFileSync(fresh, 'new');
    writeTranscript([
      {
        type: 'assistant',
        timestamp: '2026-12-29T00:00:00.000Z',
        message: { content: [{ type: 'tool_use', id: 'a', name: 'Write', input: { file_path: old } }] },
      },
    ]);
    await service.refresh({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md'],
    });
    const list = () =>
      service.list({
        sessionId: 's1',
        project: projects.getById(projectId)!,
        harness: 'claude',
        extensions: ['md'],
      });
    expect(list().items).toEqual([]);
    writeFileSync(
      join(dir, 'transcript.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-29T00:00:01.000Z',
        message: { content: [{ type: 'tool_use', id: 'b', name: 'Write', input: { file_path: fresh } }] },
      }) + '\n',
      { flag: 'a' },
    );
    await service.refresh({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md'],
    });
    expect(list().items.map((i) => i.path)).toEqual([fresh]);
  });

  it('产物列表不设 500 条上限（在架与历史都全量返回）', () => {
    writeFileSync(join(dir, 'transcript.jsonl'), '');
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO session_artifacts
         (session_id, artifact_id, path, scope, ext, name, status, size_bytes, mtime,
          first_seen_at, last_seen_at, last_source_kind, last_source_summary)
       VALUES ('s1', ?, ?, 'project', 'md', ?, ?, 1, ?, ?, ?, 'write', '')`,
    );
    for (let i = 0; i < 510; i += 1) {
      insert.run(`a${i}`, `/a-${i}.md`, `a-${i}.md`, 'active', now, now, now);
    }
    for (let i = 0; i < 501; i += 1) {
      insert.run(`h${i}`, `/h-${i}.md`, `h-${i}.md`, 'archived', now, now, now);
    }
    const list = service.list({
      sessionId: 's1',
      project: projects.getById(projectId)!,
      harness: 'claude',
      extensions: ['md'],
      includeHistory: true,
    });
    expect(list.items.filter((i) => i.status === 'active')).toHaveLength(510);
    expect(list.items.filter((i) => i.status === 'archived')).toHaveLength(501);
    expect(list.historyCount).toBe(501);
  });

  it('deleteBySession 清空会话三表', () => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO session_artifacts
         (session_id, artifact_id, path, scope, ext, name, status, size_bytes, mtime,
          first_seen_at, last_seen_at, last_source_kind, last_source_summary)
       VALUES ('s1', 'x', '/x.md', 'project', 'md', 'x.md', 'active', 1, ?, ?, ?, 'write', '')`,
    ).run(now, now, now);
    db.prepare(
      "INSERT INTO session_artifact_state (session_id, transcript_path, scan_offset, scan_tail, extensions_hash, updated_at) VALUES ('s1', NULL, 0, NULL, 'h', ?)",
    ).run(now);
    service.deleteBySession('s1');
    expect((db.prepare('SELECT COUNT(*) AS n FROM session_artifacts').get() as { n: number }).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM session_artifact_state').get() as { n: number }).n).toBe(0);
  });
});
