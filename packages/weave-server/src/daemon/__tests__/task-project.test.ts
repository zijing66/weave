import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { resolveTaskProject, superagentRecordDirSlug } from '../task-project.js';

describe('resolveTaskProject（projects/<项目>/** 归属语义）', () => {
  let db: DatabaseSync;
  let projects: ProjectRepository;
  let root: string;
  let saRoot: string;
  let biz: number;
  let sa: number;

  beforeEach(() => {
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    root = mkdtempSync(path.join(tmpdir(), 'weave-task-project-'));
    saRoot = path.join(root, 'superagent', 'weave');
    mkdirSync(saRoot, { recursive: true });
    const bizPath = path.join(root, 'vxdock-dev');
    mkdirSync(bizPath, { recursive: true });
    biz = projects.register({ path: bizPath, name: 'vxdock-dev', token: 't-biz', source: 'init' }).id;
    sa = projects.register({ path: saRoot, name: 'weave', token: 't-sa', source: 'init', superagent: true }).id;
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('superagent 仓 projects/<项目>/** 记录/测试/脚本归 <项目>，不归 superagent', () => {
    const slug = superagentRecordDirSlug('vxdock-dev', biz);
    const recDir = path.join(saRoot, 'projects', slug);
    mkdirSync(path.join(recDir, '标准测试'), { recursive: true });
    writeFileSync(path.join(recDir, '.project-id'), `${biz}\n`, 'utf-8');
    const res = resolveTaskProject(projects, path.join(recDir, '标准测试', 'run.mjs'), { superagentRoot: saRoot });
    expect(res).toMatchObject({ ok: true, projectId: biz, reason: 'superagent-record' });
  });

  it('无 marker 时按目录名/slug 对回项目；对不上不猜 superagent 而报未匹配', () => {
    const slug = superagentRecordDirSlug('vxdock-dev', biz);
    const recDir = path.join(saRoot, 'projects', slug);
    mkdirSync(recDir, { recursive: true });
    const matched = resolveTaskProject(projects, path.join(recDir, 'a.txt'), { superagentRoot: saRoot });
    expect(matched).toMatchObject({ ok: true, projectId: biz, reason: 'superagent-record' });
    const unknown = resolveTaskProject(projects, path.join(saRoot, 'projects', 'nope', 'a.txt'), {
      superagentRoot: saRoot,
    });
    expect(unknown).toMatchObject({ ok: false, reason: 'record-project-unmatched' });
  });

  it('超级代理仓其余路径归 superagent 自身维护；业务项目路径按项目根最长前缀归', () => {
    expect(resolveTaskProject(projects, path.join(saRoot, 'teams', 'a.md'), { superagentRoot: saRoot })).toMatchObject({
      ok: true,
      projectId: sa,
      reason: 'superagent-repo',
    });
    expect(resolveTaskProject(projects, path.join(root, 'vxdock-dev', 'src', 'a.ts'), { superagentRoot: saRoot })).toMatchObject({
      ok: true,
      projectId: biz,
      reason: 'project-path',
    });
    expect(resolveTaskProject(projects, path.join(root, 'elsewhere', 'a.ts'), { superagentRoot: saRoot })).toMatchObject({
      ok: false,
      reason: 'outside-projects',
    });
  });
});
