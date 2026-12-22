import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PROCESS_INJECT_SETTINGS,
  normalizeProcessInject,
  type ProcessInjectSettings,
} from '../settings.js';
import {
  applyProcessInject,
  buildProcessInjectConfig,
  mergeBuiltinProcessInjectRules,
  processInjectHookPath,
  withProcessInjectEnv,
  writeProcessInjectConfig,
} from '../process-inject.js';

const require = createRequire(import.meta.url);
const hook = require(processInjectHookPath()) as {
  applyRules: (
    config: unknown,
    command: string,
    args: string[],
    env?: Record<string, string>,
  ) => { args: string[]; env?: Record<string, string>; envChanged: boolean; matched: string[] };
  applyToSpawn: (
    command: string,
    args: string[],
    options: Record<string, unknown> | undefined,
    config: unknown,
  ) => { args: string[]; options: Record<string, unknown> };
};

const configOf = (settings: ProcessInjectSettings) => buildProcessInjectConfig(settings);

describe('process-inject hook rules', () => {
  it('builtin CDP rule appends --remote-debugging-port=0 to Chromium with --remote-debugging-pipe', () => {
    const config = configOf(DEFAULT_PROCESS_INJECT_SETTINGS);
    const res = hook.applyRules(config, '/usr/bin/chrome', ['--headless', '--remote-debugging-pipe'], {});
    expect(res.matched).toEqual(['builtin-cdp-chromium']);
    expect(res.args).toEqual(['--headless', '--remote-debugging-pipe', '--remote-debugging-port=0']);
  });

  it('is idempotent when the flag (or same flag with another value) already exists', () => {
    const config = configOf(DEFAULT_PROCESS_INJECT_SETTINGS);
    const existing = hook.applyRules(
      config,
      'msedge.exe',
      ['--remote-debugging-pipe', '--remote-debugging-port=9222'],
      {},
    );
    expect(existing.args).toEqual(['--remote-debugging-pipe', '--remote-debugging-port=9222']);
  });

  it('does not match without --remote-debugging-pipe or with an unrelated command', () => {
    const config = configOf(DEFAULT_PROCESS_INJECT_SETTINGS);
    expect(hook.applyRules(config, 'chrome', ['--headless'], {}).matched).toEqual([]);
    expect(hook.applyRules(config, 'node', ['--remote-debugging-pipe'], {}).matched).toEqual([]);
  });

  it('respects master switch and rule enabled flag', () => {
    const disabled = configOf({ ...DEFAULT_PROCESS_INJECT_SETTINGS, enabled: false });
    expect(hook.applyRules(disabled, 'chrome', ['--remote-debugging-pipe'], {}).matched).toEqual([]);
    const ruleOff = configOf({
      enabled: true,
      rules: DEFAULT_PROCESS_INJECT_SETTINGS.rules.map((r) => ({ ...r, enabled: false })),
    });
    expect(hook.applyRules(ruleOff, 'chrome', ['--remote-debugging-pipe'], {}).matched).toEqual([]);
  });

  it('injects env vars and matches env conditions', () => {
    const config = {
      enabled: true,
      rules: [
        {
          id: 'env-rule',
          name: 'env',
          enabled: true,
          match: { command: 'node', env: { MODE: 'dev' } },
          inject: { env: { FOO: 'bar' } },
        },
      ],
    };
    const res = hook.applyRules(config, 'node', ['app.js'], { MODE: 'dev' });
    expect(res.matched).toEqual(['env-rule']);
    expect(res.env).toEqual({ MODE: 'dev', FOO: 'bar' });
    expect(res.envChanged).toBe(true);
    expect(hook.applyRules(config, 'node', ['app.js'], { MODE: 'prod' }).matched).toEqual([]);
  });

  it('applyToSpawn merges injected env into spawn options', () => {
    const config = {
      enabled: true,
      rules: [
        {
          id: 'env-rule',
          name: 'env',
          enabled: true,
          match: { command: 'node' },
          inject: { env: { FOO: 'bar' } },
        },
      ],
    };
    const res = hook.applyToSpawn('node', ['app.js'], { env: { BASE: '1' } }, config);
    expect(res.options.env).toEqual({ BASE: '1', FOO: 'bar' });
  });

  it('patched execFile keeps promisified {stdout, stderr} result', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weave-proc-inject-promisify-'));
    try {
      const configPath = join(dir, 'config.json');
      writeFileSync(configPath, JSON.stringify({ enabled: true, rules: [] }));
      const script = `
        require(${JSON.stringify(processInjectHookPath())});
        const { promisify } = require('node:util');
        const { execFile } = require('node:child_process');
        promisify(execFile)(process.execPath, ['-e', 'process.stdout.write("ok")']).then((r) => {
          process.stdout.write(JSON.stringify({ stdout: r && r.stdout, stderr: r && r.stderr }));
        });
      `;
      const res = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          WEAVE_PROCESS_INJECT_ACTIVE: '1',
          WEAVE_PROCESS_INJECT_CONFIG: configPath,
        },
      });
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ stdout: 'ok', stderr: '' });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe('process-inject server helpers', () => {
  let dataDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.WEAVE_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), 'weave-proc-inject-'));
    process.env.WEAVE_DATA_DIR = dataDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
    else process.env.WEAVE_DATA_DIR = prevDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('writeProcessInjectConfig writes enabled rules and applyProcessInject applies them', () => {
    writeProcessInjectConfig(DEFAULT_PROCESS_INJECT_SETTINGS);
    const res = applyProcessInject('chrome', ['--remote-debugging-pipe'], {});
    expect(res.args).toContain('--remote-debugging-port=0');
  });

  it('withProcessInjectEnv appends a forward-slash --require and markers when enabled', () => {
    writeProcessInjectConfig(DEFAULT_PROCESS_INJECT_SETTINGS);
    const env = withProcessInjectEnv({ NODE_OPTIONS: '--max-old-space-size=4096' });
    expect(env.NODE_OPTIONS).toContain('--max-old-space-size=4096');
    expect(env.NODE_OPTIONS).toContain('--require "');
    expect(env.NODE_OPTIONS).not.toContain('\\');
    expect(env.WEAVE_PROCESS_INJECT_ACTIVE).toBe('1');
    expect(env.WEAVE_PROCESS_INJECT_CONFIG).toContain('process-inject.json');
  });

  it('withProcessInjectEnv does nothing when the master switch is off', () => {
    writeProcessInjectConfig({ ...DEFAULT_PROCESS_INJECT_SETTINGS, enabled: false });
    const env = withProcessInjectEnv({ PATH: 'x' });
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.WEAVE_PROCESS_INJECT_ACTIVE).toBeUndefined();
  });

  it('mergeBuiltinProcessInjectRules restores missing built-ins without removing user rules', () => {
    const merged = mergeBuiltinProcessInjectRules({
      enabled: true,
      rules: [
        {
          id: 'custom',
          name: 'custom',
          enabled: true,
          match: { command: 'node' },
          inject: { args: ['--trace-warnings'] },
        },
      ],
    });
    expect(merged.rules.map((r) => r.id)).toEqual(['custom', 'builtin-cdp-chromium']);
  });
});

describe('normalizeProcessInject', () => {
  it('drops invalid regex, duplicate ids, incomplete rules and keeps valid ones', () => {
    const normalized = normalizeProcessInject({
      enabled: true,
      rules: [
        {
          id: 'ok',
          name: 'ok',
          enabled: true,
          match: { command: 'node', argsAll: ['--inspect'] },
          inject: { args: ['--trace-warnings'] },
        },
        {
          id: 'ok',
          name: 'dup',
          enabled: true,
          match: { command: 'node' },
          inject: { args: ['--x'] },
        },
        {
          id: 'bad-regex',
          name: 'bad',
          enabled: true,
          match: { command: '(' },
          inject: { args: ['--x'] },
        },
        {
          id: 'no-inject',
          name: 'no-inject',
          enabled: true,
          match: { command: 'node' },
          inject: {},
        },
        {
          id: 'none-only',
          name: 'none-only',
          enabled: true,
          match: { argsNone: ['--x'] },
          inject: { args: ['--y'] },
        },
      ],
    });
    expect(normalized.rules.map((r) => r.id)).toEqual(['ok']);
  });
});
