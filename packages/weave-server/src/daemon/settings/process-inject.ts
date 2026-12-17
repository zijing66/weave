export interface ProcessInjectMatch {
  /** 正则，匹配可执行文件名（basename，忽略大小写）。 */
  command?: string;
  /** 每个正则都必须命中至少一个参数。 */
  argsAll?: string[];
  /** 任一正则命中任一参数则不注入。 */
  argsNone?: string[];
  /** 环境变量精确匹配。 */
  env?: Record<string, string>;
}

export interface ProcessInjectAction {
  /** 追加参数（幂等：同 flag 已存在则跳过）。 */
  args?: string[];
  /** 设置/覆盖环境变量。 */
  env?: Record<string, string>;
}

export interface ProcessInjectRule {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  builtin?: boolean;
  match: ProcessInjectMatch;
  inject: ProcessInjectAction;
}

export interface ProcessInjectSettings {
  enabled: boolean;
  rules: ProcessInjectRule[];
}

export const DEFAULT_PROCESS_INJECT_RULES: ProcessInjectRule[] = [
  {
    id: 'builtin-cdp-chromium',
    name: 'Chromium / Playwright CDP',
    description:
      '为带 --remote-debugging-pipe 的 Chromium 进程补开 CDP 端口，使实时画面可发现；已有端口参数不重复注入',
    enabled: true,
    builtin: true,
    match: {
      command: '(chrome|msedge|chromium|chrome-headless-shell)',
      argsAll: ['--remote-debugging-pipe'],
      argsNone: ['--remote-debugging-port'],
    },
    inject: { args: ['--remote-debugging-port=0'] },
  },
];

export const DEFAULT_PROCESS_INJECT_SETTINGS: ProcessInjectSettings = {
  enabled: true,
  rules: DEFAULT_PROCESS_INJECT_RULES,
};

function cloneProcessInjectRule(rule: ProcessInjectRule): ProcessInjectRule {
  return {
    ...rule,
    match: {
      ...(rule.match.command ? { command: rule.match.command } : {}),
      ...(rule.match.argsAll ? { argsAll: [...rule.match.argsAll] } : {}),
      ...(rule.match.argsNone ? { argsNone: [...rule.match.argsNone] } : {}),
      ...(rule.match.env ? { env: { ...rule.match.env } } : {}),
    },
    inject: {
      ...(rule.inject.args ? { args: [...rule.inject.args] } : {}),
      ...(rule.inject.env ? { env: { ...rule.inject.env } } : {}),
    },
  };
}

function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

function normalizeStringMap(raw: unknown, maxEntries = 50): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= maxEntries) break;
    if (typeof key !== 'string' || key.trim() === '' || typeof value !== 'string') continue;
    out[key.slice(0, 200)] = value.slice(0, 4000);
    count++;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** processInject 段归一：规则白名单化（正则必须合法、匹配条件与注入动作至少各有一项）。 */
export function normalizeProcessInject(raw: unknown): ProcessInjectSettings {
  if (raw === undefined || raw === null) {
    return {
      enabled: DEFAULT_PROCESS_INJECT_SETTINGS.enabled,
      rules: DEFAULT_PROCESS_INJECT_RULES.map(cloneProcessInjectRule),
    };
  }
  const obj = raw as Partial<ProcessInjectSettings>;
  const source = Array.isArray(obj.rules) ? obj.rules : DEFAULT_PROCESS_INJECT_RULES;
  const rules: ProcessInjectRule[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    if (rules.length >= 100) break;
    if (!item || typeof item !== 'object') continue;
    const r = item as Partial<ProcessInjectRule>;
    if (typeof r.id !== 'string' || r.id.trim() === '' || seen.has(r.id.trim())) continue;
    const id = r.id.trim().slice(0, 120);
    const matchRaw = (r.match ?? {}) as Partial<ProcessInjectMatch>;
    const command = typeof matchRaw.command === 'string' ? matchRaw.command.trim() : '';
    if (command && !isValidRegex(command)) continue;
    const regexList = (value: unknown): string[] | null => {
      if (value === undefined) return [];
      if (!Array.isArray(value)) return null;
      const out: string[] = [];
      for (const p of value) {
        if (typeof p !== 'string' || p.trim() === '') return null;
        const pattern = p.trim().slice(0, 2000);
        if (!isValidRegex(pattern)) return null;
        out.push(pattern);
        if (out.length >= 50) break;
      }
      return out;
    };
    const argsAll = regexList(matchRaw.argsAll);
    const argsNone = regexList(matchRaw.argsNone);
    if (argsAll === null || argsNone === null) continue;
    const matchEnv = normalizeStringMap(matchRaw.env);
    const match: ProcessInjectMatch = {
      ...(command ? { command } : {}),
      ...(argsAll.length > 0 ? { argsAll } : {}),
      ...(argsNone.length > 0 ? { argsNone } : {}),
      ...(matchEnv ? { env: matchEnv } : {}),
    };
    if (!match.command && !match.argsAll && !match.env) continue;
    const injectRaw = (r.inject ?? {}) as Partial<ProcessInjectAction>;
    const injectArgs = Array.isArray(injectRaw.args)
      ? injectRaw.args
          .filter((a): a is string => typeof a === 'string' && a.trim() !== '')
          .slice(0, 50)
          .map((a) => a.slice(0, 2000))
      : [];
    const injectEnv = normalizeStringMap(injectRaw.env);
    if (injectArgs.length === 0 && !injectEnv) continue;
    seen.add(id);
    rules.push({
      id,
      name: typeof r.name === 'string' && r.name.trim() !== '' ? r.name.trim().slice(0, 200) : id,
      ...(typeof r.description === 'string' && r.description.trim() !== ''
        ? { description: r.description.trim().slice(0, 1000) }
        : {}),
      enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
      ...(r.builtin === true ? { builtin: true } : {}),
      match,
      inject: {
        ...(injectArgs.length > 0 ? { args: injectArgs } : {}),
        ...(injectEnv ? { env: injectEnv } : {}),
      },
    });
  }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PROCESS_INJECT_SETTINGS.enabled,
    rules,
  };
}
