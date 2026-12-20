import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readMcpRows } from '../mcp-rows.js';

let fakeHome: string;
let projectDir: string;
let origHome: string | undefined;
let origProfile: string | undefined;

beforeAll(() => {
  origHome = process.env.HOME;
  origProfile = process.env.USERPROFILE;
  fakeHome = mkdtempSync(join(tmpdir(), 'weave-mcprows-home-'));
  projectDir = mkdtempSync(join(tmpdir(), 'weave-mcprows-proj-'));
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  writeFileSync(
    join(projectDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { alpha: { command: 'npx' }, denied: { command: 'node' } } }),
  );
  mkdirSync(join(projectDir, '.claude'), { recursive: true });
  writeFileSync(
    join(projectDir, '.claude', 'settings.json'),
    JSON.stringify({ disabledMcpjsonServers: ['denied'] }),
  );
  writeFileSync(
    join(fakeHome, '.claude.json'),
    JSON.stringify({
      mcpServers: { userLevel: { command: 'u' } },
      projects: {
        // 键形 = 项目路径 posix 正斜杠（宿主写法）
        [projectDir.replace(/\\/g, '/')]: { mcpServers: { localOne: { command: 'l' } } },
      },
    }),
  );
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  writeFileSync(
    join(fakeHome, '.codex', 'config.toml'),
    '# rows\n[mcp_servers.zeta]\ncommand = "uvx"\n',
  );
});

afterAll(() => {
  process.env.HOME = origHome;
  process.env.USERPROFILE = origProfile;
  rmSync(fakeHome, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

describe('readMcpRows — 工具行装配（模型协议 ToolStateRow）', () => {
  it('sanity: homedir 隔离生效（user 面文件都落 fakeHome）', () => {
    expect(homedir()).toBe(fakeHome);
  });

  it('三个 (harness, scope) 面各出一行，installScopes 随行携带', async () => {
    const rows = await readMcpRows(projectDir);
    const pick = (harness: string, key: string) => rows.find((r) => r.harness === harness && r.key === key);

    // claude 项目面：.mcp.json
    const alpha = pick('claude', 'alpha');
    expect(alpha?.scope).toBe('project');
    expect(alpha?.installScopes).toEqual(['project', 'local', 'user']);
    expect(alpha?.detail).toEqual({ command: 'npx' });

    // claude user 面：~/.claude.json 顶层 mcpServers
    const userLevel = pick('claude', 'userLevel');
    expect(userLevel?.scope).toBe('user');
    expect(userLevel?.detail).toEqual({ command: 'u' });

    // claude local 面：~/.claude.json projects 段（宿主 `claude mcp add` 落点）
    const localOne = pick('claude', 'localOne');
    expect(localOne?.scope).toBe('local');
    expect(localOne?.enable).toBeNull();
    expect(localOne?.effective).toBe(true);
    expect(localOne?.detail).toEqual({ command: 'l' });

    // codex user 面：config.toml
    const zeta = pick('codex', 'zeta');
    expect(zeta?.scope).toBe('user');
    expect(zeta?.installScopes).toEqual(['project', 'user']);
    expect(zeta?.detail).toEqual({ command: 'uvx' });
  });

  it('启停链：override 优先，inherit 跟随 enableAll（未放行 = false）', async () => {
    const rows = await readMcpRows(projectDir);
    const pick = (key: string) => rows.find((r) => r.harness === 'claude' && r.key === key)!;

    // alpha：无覆盖 → inherit，effective = enableAll = false
    expect(pick('alpha').enable).toBe('inherit');
    expect(pick('alpha').effective).toBe(false);
    // denied：显式 disabled → off / false
    expect(pick('denied').enable).toBe('off');
    expect(pick('denied').effective).toBe(false);
  });

  it('内置目录：未配置不出现占位行（不自动写用户配置，存量已装才带 builtin 标记）', async () => {
    const rows = await readMcpRows(projectDir);
    expect(rows.filter((r) => r.key.startsWith('weave-'))).toEqual([]);
  });

  it('user 面行无启停语义（enable = null，effective 恒 true）', async () => {
    const rows = await readMcpRows(projectDir);
    const zeta = rows.find((r) => r.harness === 'codex')!;
    expect(zeta.enable).toBeNull();
    expect(zeta.effective).toBe(true);
  });
});
