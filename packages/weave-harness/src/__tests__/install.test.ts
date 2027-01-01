import { describe, expect, it, vi, afterEach } from 'vitest';
import { HARNESS_INSTALL } from '../install.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HARNESS_INSTALL 升级检测与安装计划', () => {
  it('claude / codex：npm 安装最新版（shell）', () => {
    for (const [h, pkg] of [
      ['claude', '@anthropic-ai/claude-code'],
      ['codex', '@openai/codex'],
    ] as const) {
      const plan = HARNESS_INSTALL[h].plan({ installed: true, bin: null });
      expect(plan).toEqual({ command: `npm install -g ${pkg}@latest`, args: [], shell: true });
    }
  });

  it('agy：已装走解析出的 bin update；未装按平台走官方安装脚本', () => {
    expect(HARNESS_INSTALL.antigravity.plan({ installed: true, bin: '/x/agy' })).toEqual({
      command: '/x/agy',
      args: ['update'],
      shell: false,
    });
    const fresh = HARNESS_INSTALL.antigravity.plan({ installed: false, bin: null });
    if (process.platform === 'win32') {
      expect(fresh.command).toBe('powershell.exe');
      expect(fresh.args.join(' ')).toContain('install.ps1');
    } else {
      expect(fresh.command).toBe('sh');
      expect(fresh.args.join(' ')).toContain('install.sh');
    }
  });

  it('latestVersion 解析 npm 与 agy manifest 的 version 字段', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => ({ version: url.includes('registry.npmjs.org') ? '9.9.9' : '1.6.7' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await HARNESS_INSTALL.claude.latestVersion()).toBe('9.9.9');
    expect(await HARNESS_INSTALL.codex.latestVersion()).toBe('9.9.9');
    expect(await HARNESS_INSTALL.antigravity.latestVersion()).toBe('1.6.7');
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/manifests/'))).toBe(true);
  });

  it('latestVersion 源不可用 → null（不抛）', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline');
    });
    expect(await HARNESS_INSTALL.claude.latestVersion()).toBeNull();
    expect(await HARNESS_INSTALL.antigravity.latestVersion()).toBeNull();
  });
});
