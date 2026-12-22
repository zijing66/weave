'use strict';

const fs = require('node:fs');
const util = require('node:util');

let cached = { file: null, mtimeMs: -1, size: -1, config: null };

function loadConfig(file) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (cached.file === file && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.config;
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const config =
      parsed && typeof parsed === 'object' && Array.isArray(parsed.rules)
        ? parsed
        : { enabled: false, rules: [] };
    cached = { file, mtimeMs: st.mtimeMs, size: st.size, config };
    return config;
  } catch {
    cached = { file, mtimeMs: -1, size: -1, config: null };
    return null;
  }
}

function basenameOf(command) {
  let s = String(command || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function compile(pattern) {
  try {
    return new RegExp(String(pattern), 'i');
  } catch {
    return null;
  }
}

function ruleMatches(rule, command, args, env) {
  if (!rule || rule.enabled === false) return false;
  const match = rule.match || {};
  if (match.command) {
    const re = compile(match.command);
    if (!re || !re.test(basenameOf(command))) return false;
  }
  if (Array.isArray(match.argsAll)) {
    for (const pattern of match.argsAll) {
      const re = compile(pattern);
      if (!re) return false;
      if (!args.some((arg) => re.test(String(arg)))) return false;
    }
  }
  if (Array.isArray(match.argsNone)) {
    for (const pattern of match.argsNone) {
      const re = compile(pattern);
      if (!re) continue;
      if (args.some((arg) => re.test(String(arg)))) return false;
    }
  }
  if (match.env && typeof match.env === 'object') {
    for (const [key, value] of Object.entries(match.env)) {
      if ((env ? env[key] : undefined) !== value) return false;
    }
  }
  return true;
}

function hasFlag(args, injected) {
  const eq = injected.indexOf('=');
  if (eq > 0) {
    const flag = injected.slice(0, eq);
    return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  }
  return args.some((arg) => arg === injected || arg.startsWith(`${injected}=`));
}

function applyRules(config, command, args, env) {
  const inputArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  const outArgs = inputArgs.slice();
  let outEnv = env ? { ...env } : undefined;
  let envChanged = false;
  const matched = [];
  if (!config || config.enabled === false || !Array.isArray(config.rules)) {
    return { args: outArgs, env: outEnv, envChanged, matched };
  }
  for (const rule of config.rules) {
    if (!ruleMatches(rule, command, outArgs, outEnv ?? env)) continue;
    matched.push(rule.id);
    const inject = rule.inject || {};
    if (Array.isArray(inject.args)) {
      for (const raw of inject.args) {
        if (typeof raw !== 'string' || raw === '') continue;
        if (!hasFlag(outArgs, raw)) outArgs.push(raw);
      }
    }
    if (inject.env && typeof inject.env === 'object') {
      if (!outEnv) outEnv = {};
      for (const [key, value] of Object.entries(inject.env)) {
        if (typeof value !== 'string') continue;
        outEnv[key] = value;
        envChanged = true;
      }
    }
  }
  return { args: outArgs, env: outEnv, envChanged, matched };
}

function splitArgs(args, options, rest) {
  if (Array.isArray(args)) {
    if (typeof options === 'function') return { args, options: undefined, rest: [options, ...rest] };
    return { args, options, rest };
  }
  if (typeof args === 'function') return { args: [], options: undefined, rest: [args, ...rest] };
  if (args && typeof args === 'object') {
    if (typeof options === 'function') return { args: [], options: args, rest: [options, ...rest] };
    return { args: [], options: args, rest };
  }
  return { args: [], options, rest };
}

function applyToSpawn(command, args, options, config) {
  const opts = options && typeof options === 'object' ? { ...options } : {};
  const baseEnv = opts.env ?? process.env;
  const res = applyRules(config, command, args, baseEnv);
  const nextOpts = { ...opts };
  if (res.envChanged) nextOpts.env = res.env;
  return { args: res.args, options: nextOpts };
}

function patchChildProcess() {
  const cp = require('node:child_process');
  if (cp.__weaveProcessInjectPatched) return;
  cp.__weaveProcessInjectPatched = true;
  const configPath = process.env.WEAVE_PROCESS_INJECT_CONFIG;
  if (!configPath) return;
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const orig = cp[name];
    if (typeof orig !== 'function') continue;
    const patched = function patched(command, args, options, ...rest) {
      const split = splitArgs(args, options, rest);
      const config = loadConfig(configPath);
      if (!config) return orig.call(this, command, split.args, split.options, ...split.rest);
      const applied = applyToSpawn(command, split.args, split.options, config);
      return orig.call(this, command, applied.args, applied.options, ...split.rest);
    };
    if (typeof orig[util.promisify.custom] === 'function') {
      patched[util.promisify.custom] = (...callArgs) =>
        new Promise((resolve, reject) => {
          patched(...callArgs, (err, stdout, stderr) => {
            if (err) {
              if (stdout !== undefined) err.stdout = stdout;
              if (stderr !== undefined) err.stderr = stderr;
              reject(err);
              return;
            }
            resolve({ stdout, stderr });
          });
        });
    }
    cp[name] = patched;
  }
}

if (process.env.WEAVE_PROCESS_INJECT_ACTIVE === '1') {
  patchChildProcess();
}

module.exports = {
  loadConfig,
  applyRules,
  applyToSpawn,
  patchChildProcess,
};
