import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { createWeaveServer } from '../daemon/server.js';

const PROJECT_TOKEN = 'ptoken';

/** Hand-written config the routes must preserve around [mcp_servers.*]. */
const SEED = `# user config
model = "gpt"

[mcp_servers.existing]
command = "existing"

[other_section]
key = "value"
`;

describe('daemon server — codex MCP (config.toml)', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let projectId: number;
  let configFile: string;
  let projectDir: string;
  const tempDirs: string[] = [];
  let origHome: string | undefined;
  let origProfile: string | undefined;

  beforeAll(async () => {
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projectDir = mkdtempSync(join(tmpdir(), 'weave-cxmcp-proj-'));
    tempDirs.push(projectDir);
    mkdirSync(join(projectDir, '.weave'), { recursive: true });
    writeFileSync(join(projectDir, '.weave', 'config.yaml'), 'harnesses: ["claude", "codex"]\n');
    const row = projects.register({
      path: projectDir,
      name: 'proj',
      token: PROJECT_TOKEN,
      source: 'init',
    });
    projectId = row.id;

    const home = mkdtempSync(join(tmpdir(), 'weave-cxmcp-home-'));
    tempDirs.push(home);
    configFile = join(home, '.codex', 'config.toml');
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(configFile, SEED);
    // 路由按 homedir() 找 config.toml——测试把 home 指到临时目录，绝不碰真 home。
    origHome = process.env.HOME;
    origProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    server = createWeaveServer({
      projects,
      port: 0,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server.close();
    db.close();
    process.env.HOME = origHome;
    process.env.USERPROFILE = origProfile;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const auth = { 'content-type': 'application/json' };
  const install = (body: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/projects/${projectId}/install`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(body),
    });
  const uninstall = (body: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/projects/${projectId}/uninstall`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(body),
    });

  it('GET /projects/:id/mcp includes codex servers from config.toml', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/${projectId}/mcp`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      rows: Array<{ key: string; harness: string; scope: string; installScopes: string[]; enable: string | null; effective: boolean; detail: { command: string } }>;
    };
    const existing = data.rows.find((r) => r.harness === 'codex' && r.key === 'existing');
    expect(existing?.detail).toEqual({ command: 'existing' });
    // codex 面支持 project/user 档；该行住在 user 档，enable 无启停语义。
    expect(existing?.scope).toBe('user');
    expect(existing?.installScopes).toEqual(['project', 'user']);
    expect(existing?.enable).toBeNull();
    expect(existing?.effective).toBe(true);
  });

  it('POST install harness=codex writes a config.toml section', async () => {
    const res = await install({
      category: 'mcp',
      name: 'weave',
      mcpConfig: { command: 'npx', args: ['-y', 'weave'] },
      scope: 'user',
      harness: 'codex',
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { scope: string; harness: string };
    expect(body.scope).toBe('user');
    expect(body.harness).toBe('codex');

    const raw = readFileSync(configFile, 'utf-8');
    expect(raw).toContain('# user config');
    expect(raw).toContain('[other_section]');
    expect(raw).toContain('[mcp_servers.weave]');
    expect(raw).toContain('args = ["-y", "weave"]');
  });

  it('GET /mcp reflects the installed codex server', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/${projectId}/mcp`);
    const data = (await res.json()) as {
      rows: Array<{ key: string; harness: string; detail: { command: string; args?: string[] } }>;
    };
    const weave = data.rows.find((r) => r.harness === 'codex' && r.key === 'weave');
    expect(weave?.detail).toEqual({ command: 'npx', args: ['-y', 'weave'] });
  });

  it('install harness=codex supports project scope (.codex/config.toml)', async () => {
    const res = await install({
      category: 'mcp',
      name: 'bad',
      mcpConfig: { command: 'x' },
      scope: 'project',
      harness: 'codex',
    });
    expect(res.status).toBe(201);
    expect((await res.json()) as { scope: string }).toMatchObject({ scope: 'project' });
    const raw = readFileSync(join(projectDir, '.codex', 'config.toml'), 'utf-8');
    expect(raw).toContain('[mcp_servers.bad]');
    expect(raw).toContain('command = "x"');
  });

  it('install harness=codex returns 409 when already configured', async () => {
    const res = await install({
      category: 'mcp',
      name: 'weave',
      mcpConfig: { command: 'npx' },
      scope: 'user',
      harness: 'codex',
    });
    expect(res.status).toBe(409);
  });

  it('uninstall harness=codex removes the section, then 404', async () => {
    const ok = await uninstall({ category: 'mcp', name: 'weave', scope: 'user', harness: 'codex' });
    expect(ok.status).toBe(200);
    const raw = readFileSync(configFile, 'utf-8');
    expect(raw).not.toContain('[mcp_servers.weave]');
    expect(raw).toContain('[mcp_servers.existing]');
    expect(raw).toContain('[other_section]');

    const missing = await uninstall({ category: 'mcp', name: 'weave', scope: 'user', harness: 'codex' });
    expect(missing.status).toBe(404);
  });
});
