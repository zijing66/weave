import { createRequire } from 'node:module';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { getProcessInjectConfigPath } from '../db/paths.js';
import {
  DEFAULT_PROCESS_INJECT_SETTINGS,
  readDaemonSettingsSync,
  type ProcessInjectRule,
  type ProcessInjectSettings,
} from './settings.js';

interface ProcessInjectHook {
  loadConfig(file: string): ProcessInjectConfig | null;
  applyRules(
    config: ProcessInjectConfig | null,
    command: string,
    args: string[],
    env?: Record<string, string>,
  ): { args: string[]; env?: Record<string, string>; envChanged: boolean; matched: string[] };
}

export interface ProcessInjectConfig {
  version: number;
  enabled: boolean;
  rules: ProcessInjectRule[];
}

const require = createRequire(import.meta.url);
const hookPath = fileURLToPath(new URL('../../res/process-inject/hook.cjs', import.meta.url));
const hook = require(hookPath) as ProcessInjectHook;

export function processInjectHookPath(): string {
  return hookPath;
}

export function processInjectConfigPath(): string {
  return getProcessInjectConfigPath();
}

export function buildProcessInjectConfig(settings: ProcessInjectSettings): ProcessInjectConfig {
  return {
    version: 1,
    enabled: settings.enabled,
    rules: settings.enabled ? settings.rules.filter((rule) => rule.enabled) : [],
  };
}

/** 写规则快照（daemon 启动 / 保存设置时调用；hook 与 server 都读这一份）。 */
export function writeProcessInjectConfig(settings: ProcessInjectSettings): void {
  const file = processInjectConfigPath();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(buildProcessInjectConfig(settings), null, 2)}\n`, 'utf8');
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function syncProcessInjectConfig(): void {
  const settings = readDaemonSettingsSync().processInject ?? DEFAULT_PROCESS_INJECT_SETTINGS;
  writeProcessInjectConfig(settings);
}

export function loadProcessInjectConfig(): ProcessInjectConfig | null {
  return hook.loadConfig(processInjectConfigPath());
}

/** server 侧在 spawn 前应用规则（覆盖 weave 直接起的进程，不依赖 Node preload）。 */
export function applyProcessInject(
  command: string,
  args: string[],
  env: Record<string, string>,
): { args: string[]; env: Record<string, string> } {
  const config = loadProcessInjectConfig();
  if (!config) return { args, env };
  const applied = hook.applyRules(config, command, args, env);
  return { args: applied.args, env: applied.envChanged && applied.env ? applied.env : env };
}

/** 给会话环境挂上 Node preload hook（只有配置快照启用时才挂）。 */
export function withProcessInjectEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  const config = loadProcessInjectConfig();
  if (!config || config.enabled === false) return out;
  const normalizedHook = hookPath.replace(/\\/g, '/');
  const requireArg = `--require "${normalizedHook}"`;
  const existing = out.NODE_OPTIONS?.trim();
  if (!existing || !existing.includes(normalizedHook)) {
    out.NODE_OPTIONS = existing ? `${existing} ${requireArg}` : requireArg;
  }
  out.WEAVE_PROCESS_INJECT_CONFIG = processInjectConfigPath();
  out.WEAVE_PROCESS_INJECT_ACTIVE = '1';
  return out;
}

/** 恢复内置规则：按 id 补回缺失的内置项（已有的用户规则与内置项原样保留）。 */
export function mergeBuiltinProcessInjectRules(settings: ProcessInjectSettings): ProcessInjectSettings {
  const rules = [...settings.rules];
  const ids = new Set(rules.map((rule) => rule.id));
  for (const builtin of DEFAULT_PROCESS_INJECT_SETTINGS.rules) {
    if (ids.has(builtin.id)) continue;
    rules.push({
      ...builtin,
      match: {
        ...builtin.match,
        ...(builtin.match.argsAll ? { argsAll: [...builtin.match.argsAll] } : {}),
        ...(builtin.match.argsNone ? { argsNone: [...builtin.match.argsNone] } : {}),
      },
      inject: {
        ...(builtin.inject.args ? { args: [...builtin.inject.args] } : {}),
      },
    });
  }
  return { ...settings, rules };
}
