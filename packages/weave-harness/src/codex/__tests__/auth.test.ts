import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codexAuthStateOf, CODEX_AUTH_PROBE } from '../auth.js';

/**
 * codex 认证态探测：自定义 provider（config.toml model_provider + 凭据键）/
 * 官方登录（auth.json tokens|OPENAI_API_KEY）/ env 兜底。home 参数注入临时
 * 目录——绝不碰真机 ~/.codex（weave-tests-touch-real-codex-config 教训）。
 */

let savedKey: string | undefined;
let home: string;

beforeEach(async () => {
  savedKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  home = await mkdtemp(path.join(tmpdir(), 'codex-auth-'));
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedKey;
  await rm(home, { recursive: true, force: true });
});

const writeConfig = async (toml: string): Promise<void> => {
  await mkdir(path.join(home, '.codex'), { recursive: true });
  await writeFile(path.join(home, '.codex', 'config.toml'), toml, 'utf-8');
};

describe('codexAuthStateOf（三层轻判据）', () => {
  it('model_provider 指向带凭据的自定义条目 → provider（最高优先）', async () => {
    await writeConfig(
      [
        'model_provider = "custom"',
        '[model_providers.custom]',
        'name = "gw"',
        'base_url = "https://gw"',
        'wire_api = "responses"',
        'experimental_bearer_token = "t"',
        'requires_openai_auth = false',
      ].join('\n'),
    );
    expect(await codexAuthStateOf(home)).toBe('provider');
  });

  it('provider 指向 openai 或条目无凭据 → 不算 provider；auth.json tokens → oauth', async () => {
    await writeConfig('model_provider = "openai"\n');
    expect(await codexAuthStateOf(home)).toBe('none');
    await writeConfig(
      ['model_provider = "custom"', '[model_providers.custom]', 'name = "gw"'].join('\n'),
    );
    expect(await codexAuthStateOf(home)).toBe('none');
    await writeFile(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { id_token: 'x' } }),
      'utf-8',
    );
    expect(await codexAuthStateOf(home)).toBe('oauth');
  });

  it('盘上全无 → env 兜底；env 也没有 → none；probe 引导句', async () => {
    const none = await CODEX_AUTH_PROBE.probe({ homedir: home });
    expect(none.state).toBe('none');
    expect(none.reason).toContain('codex');
    process.env.OPENAI_API_KEY = 'k';
    expect(await codexAuthStateOf(home)).toBe('env');
  });
});
