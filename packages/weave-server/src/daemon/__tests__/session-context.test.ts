import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { purgeSession } from '../../hooks/session-purge.js';
import { buildMirrorDoc } from '../../hooks/mirror.js';
import { HISTORY_TABLES } from '../backup-archive.js';
import {
  SessionProjectContextService,
  sessionContextFilePath,
  sessionContextReadState,
} from '../session-context.js';

describe('SessionProjectContextService', () => {
  let db: DatabaseSync;
  let root: string;
  let projects: ProjectRepository;
  let host: { id: number };
  let primary: { id: number };
  let related: { id: number };
  let service: SessionProjectContextService;

  beforeEach(() => {
    db = openDatabase(':memory:');
    root = mkdtempSync(join(tmpdir(), 'weave-ctx-'));
    projects = new ProjectRepository(db);
    host = projects.register({ path: '/host', name: 'host', token: 'tok-h', source: 'init', superagent: true });
    primary = projects.register({ path: '/primary', name: 'primary', token: 'tok-p', source: 'init' });
    related = projects.register({ path: '/related', name: 'related', token: 'tok-r', source: 'init' });
    service = new SessionProjectContextService(db, { dataDir: root, projects });
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('状态派生：无行 unconfigured / 空 empty / 有内容 configured / 未知 schema unsupported', () => {
    expect(sessionContextReadState(null)).toBe('unconfigured');
    const empty = service.create({
      sessionId: 's-empty',
      hostProjectId: host.id,
      harness: 'claude',
      primaryProjectId: null,
    });
    expect(sessionContextReadState(empty)).toBe('empty');
    const withPrimary = service.create({
      sessionId: 's-primary',
      hostProjectId: host.id,
      harness: 'claude',
      primaryProjectId: primary.id,
    });
    expect(sessionContextReadState(withPrimary)).toBe('configured');
    expect(sessionContextReadState({ ...withPrimary, schemaVersion: 99 })).toBe('unsupported_version');
  });

  it('创建即物化 weave.json（0600 字段形）且 revision/CAS 保存生效；校验去重/不含主仓/上限', () => {
    service.create({
      sessionId: 's1',
      hostProjectId: host.id,
      harness: 'claude',
      primaryProjectId: primary.id,
    });
    const file = sessionContextFilePath(host.id, 's1', root);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({
      version: 1,
      sessionId: 's1',
      revision: 1,
      primaryProjectId: primary.id,
      projectIds: [],
    });
    const saved = service.saveProjectIds({
      sessionId: 's1',
      expectedRevision: 1,
      projectIds: [related.id, related.id],
    });
    expect(saved.ok).toBe(true);
    expect(saved.row).toMatchObject({ revision: 2, projectIds: [related.id] });
    expect(JSON.parse(readFileSync(file, 'utf-8')).projectIds).toEqual([related.id]);
    const stale = service.saveProjectIds({ sessionId: 's1', expectedRevision: 1, projectIds: [] });
    expect(stale).toMatchObject({ ok: false, error: 'revision_conflict', currentRevision: 2 });
    const withPrimary = service.saveProjectIds({
      sessionId: 's1',
      expectedRevision: 2,
      projectIds: [primary.id],
    });
    expect(withPrimary).toMatchObject({ ok: false, error: 'invalid' });
    const tooMany = service.saveProjectIds({
      sessionId: 's1',
      expectedRevision: 2,
      projectIds: Array.from({ length: 51 }, (_, i) => i + 1000),
    });
    expect(tooMany).toMatchObject({ ok: false, error: 'invalid' });
  });

  it('legacy 无行首次 PUT revision 0 建行；未知 schema 行只读拒绝', () => {
    const created = service.saveProjectIds({
      sessionId: 'legacy',
      expectedRevision: 0,
      projectIds: [related.id],
      hostProjectId: host.id,
      harness: 'claude',
    });
    expect(created.ok).toBe(true);
    expect(created.row).toMatchObject({ revision: 1, projectIds: [related.id] });
    const conflict = service.saveProjectIds({
      sessionId: 'legacy2',
      expectedRevision: 3,
      projectIds: [],
      hostProjectId: host.id,
      harness: 'claude',
    });
    expect(conflict).toMatchObject({ ok: false, error: 'revision_conflict', currentRevision: 0 });
    service.create({ sessionId: 'future', hostProjectId: host.id, harness: 'claude' });
    db.prepare('UPDATE session_project_context SET schema_version = 99 WHERE session_id = ?').run('future');
    expect(service.saveProjectIds({ sessionId: 'future', expectedRevision: 1, projectIds: [] })).toMatchObject({
      ok: false,
      error: 'unsupported_version',
    });
  });

  it('启动对账：DB 重写损坏物化文件、清理孤儿目录、保留未知 schema 现场', () => {
    service.create({ sessionId: 's1', hostProjectId: host.id, harness: 'claude', primaryProjectId: primary.id });
    const file = sessionContextFilePath(host.id, 's1', root);
    writeFileSync(file, '{broken');
    const orphan = join(root, 'local', 'session-context', String(host.id), 'deadbeef');
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, 'weave.json'), '{}');
    db.prepare(
      `INSERT INTO session_project_context
       (session_id, host_project_id, harness, state, schema_version, revision, updated_at)
       VALUES ('s-future', ?, 'claude', 'active', 99, 1, ?)`,
    ).run(host.id, new Date().toISOString());
    const futureDir = dirname(sessionContextFilePath(host.id, 's-future', root));
    mkdirSync(futureDir, { recursive: true });
    writeFileSync(join(futureDir, 'weave.json'), '{"keep":true}');
    const result = service.reconcile();
    expect(result.written).toBe(1);
    expect(result.removed).toBe(1);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ sessionId: 's1', revision: 1 });
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(join(futureDir, 'weave.json'), 'utf-8')).toBe('{"keep":true}');
  });

  it('mirror 快照只放可用项目，并进 buildMirrorDoc', () => {
    service.create({ sessionId: 's1', hostProjectId: host.id, harness: 'claude', primaryProjectId: primary.id });
    service.saveProjectIds({ sessionId: 's1', expectedRevision: 1, projectIds: [related.id] });
    projects.setArchived(related.id, true);
    const contexts = service.mirrorContextsForHost(host.id);
    expect(contexts.s1).toMatchObject({
      revision: 2,
      primary: { id: primary.id, name: 'primary', root: projects.getById(primary.id)!.path },
      projects: [],
    });
    const hostRow = projects.getById(host.id)!;
    const doc = buildMirrorDoc(hostRow, [], {}, {}, contexts);
    expect(doc.sessionContexts?.s1.revision).toBe(2);
  });

  it('operation/pending 幂等与原子认领、过期回收', () => {
    const first = service.createOperation({
      operationId: 'op1',
      projectId: host.id,
      harness: 'codex',
      requestHash: 'h1',
    });
    expect(first.created).toBe(true);
    const replay = service.createOperation({
      operationId: 'op1',
      projectId: host.id,
      harness: 'codex',
      requestHash: 'h1',
    });
    expect(replay).toMatchObject({ created: false, conflict: false });
    const mismatch = service.createOperation({
      operationId: 'op1',
      projectId: host.id,
      harness: 'codex',
      requestHash: 'other',
    });
    expect(mismatch.conflict).toBe(true);
    service.createPending({
      instanceId: 'inst1',
      operationId: 'op1',
      projectId: host.id,
      harness: 'codex',
      expectedSessionId: 'sess-1',
      context: { primaryProjectId: primary.id },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(service.claimPending('inst1', 'sess-other')).toBeNull();
    expect(service.claimPending('inst1', 'sess-1')?.state).toBe('claimed');
    expect(service.claimPending('inst1', 'sess-1')).toBeNull();
    service.createPending({
      instanceId: 'inst2',
      operationId: 'op1',
      projectId: host.id,
      harness: 'codex',
      context: {},
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    service.updateOperation('op1', { expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(service.sweep()).toBeGreaterThanOrEqual(2);
    expect(service.getPending('inst2')?.state).toBe('expired');
    expect(service.getOperation('op1')?.state).toBe('expired');
  });

  it('删除会话清上下文与物化档；tombstone 重试可清理', () => {
    service.create({ sessionId: 's1', hostProjectId: host.id, harness: 'claude', primaryProjectId: primary.id });
    const file = sessionContextFilePath(host.id, 's1', root);
    expect(existsSync(file)).toBe(true);
    const sessions = new SessionRepository(db);
    sessions.touch('s1', host.id);
    purgeSession(
      {
        sessions,
        events: { deleteBySession: () => 0 } as never,
        sessionContexts: service,
      },
      's1',
    );
    expect(service.get('s1')).toBeNull();
    expect(existsSync(file)).toBe(false);
    // 孤儿文件 + tombstone 下轮 sweep 清掉
    const orphanDir = join(root, 'local', 'session-context', String(host.id), 'orphan');
    mkdirSync(orphanDir, { recursive: true });
    db.prepare(
      `INSERT INTO session_project_tombstone
       (session_id, host_project_id, delete_pending, attempts, created_at, updated_at)
       VALUES ('s1', ?, 1, 0, ?, ?)`,
    ).run(host.id, new Date().toISOString(), new Date().toISOString());
    service.sweep();
    expect(db.prepare('SELECT * FROM session_project_tombstone').all()).toEqual([]);
  });

  it('备份历史表白名单包含上下文表', () => {
    expect(HISTORY_TABLES).toEqual(
      expect.arrayContaining([
        'session_project_context',
        'session_project_operation',
        'session_project_pending',
        'session_project_tombstone',
      ]),
    );
  });
});
