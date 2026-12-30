import type { McpServerConfig } from '@/lib/api';

export interface McpJsonDraftEntry {
  name: string;
  config: McpServerConfig;
  kind: 'stdio' | 'http';
  summary: string;
}

export interface McpJsonParseResult {
  batch: boolean;
  entries: McpJsonDraftEntry[];
  errors: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validName(name: string): boolean {
  return name.trim() !== '' && !name.includes('/') && !name.includes('\\') && !name.includes('..') && !/[\r\n]/.test(name);
}

function validateConfig(raw: unknown, path: string): { config: McpServerConfig; kind: 'stdio' | 'http'; summary: string } | string {
  if (!isRecord(raw)) return `${path}: 必须是对象`;
  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasCommand && (typeof raw.command !== 'string' || raw.command.trim() === '')) {
    return `${path}.command: 必须是非空字符串`;
  }
  if (hasUrl && (typeof raw.url !== 'string' || raw.url.trim() === '')) {
    return `${path}.url: 必须是非空字符串`;
  }
  if (hasCommand && hasUrl) return `${path}: 只能填 command 或 url 之一`;
  if (!hasCommand && !hasUrl) return `${path}: 必须填非空 command 或 url`;
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== 'string'))) {
    return `${path}.args: 必须是字符串数组`;
  }
  for (const field of ['env', 'headers'] as const) {
    if (raw[field] === undefined) continue;
    if (!isRecord(raw[field])) return `${path}.${field}: 必须是字符串映射`;
    for (const [k, v] of Object.entries(raw[field])) {
      if (typeof v !== 'string') return `${path}.${field}.${k}: 必须是字符串`;
    }
  }
  if (raw.type !== undefined && typeof raw.type !== 'string') return `${path}.type: 必须是字符串`;
  if (raw.bearerTokenEnvVar !== undefined && typeof raw.bearerTokenEnvVar !== 'string') {
    return `${path}.bearerTokenEnvVar: 必须是字符串`;
  }
  if (hasCommand) {
    const args = Array.isArray(raw.args) ? (raw.args as string[]) : [];
    return {
      config: { ...raw } as unknown as McpServerConfig,
      kind: 'stdio',
      summary: [raw.command as string, ...args].join(' '),
    };
  }
  return {
    config: { ...raw } as unknown as McpServerConfig,
    kind: 'http',
    summary: raw.url as string,
  };
}

/**
 * 解析手动添加的原始 JSON：
 * - `mcpServers` 信封 = 批量，名称取 key；
 * - 其余对象 = 单条配置，名称取名称框。
 */
export function parseMcpJsonDraft(text: string, singleName: string): McpJsonParseResult {
  if (!text.trim()) return { batch: false, entries: [], errors: [] };
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (e) {
    return { batch: false, entries: [], errors: [`JSON 语法错误：${e instanceof Error ? e.message : String(e)}`] };
  }
  if (!isRecord(root)) return { batch: false, entries: [], errors: ['顶层必须是 JSON 对象'] };

  if ('mcpServers' in root) {
    if (!isRecord(root.mcpServers)) {
      return { batch: true, entries: [], errors: ['mcpServers 必须是对象（name → 配置）'] };
    }
    const pairs = Object.entries(root.mcpServers);
    if (pairs.length === 0) return { batch: true, entries: [], errors: ['mcpServers 里至少需要一条配置'] };
    const entries: McpJsonDraftEntry[] = [];
    const errors: string[] = [];
    for (const [name, raw] of pairs) {
      if (!validName(name)) {
        errors.push(`mcpServers.${name}: 名称无效`);
        continue;
      }
      const parsed = validateConfig(raw, `mcpServers.${name}`);
      if (typeof parsed === 'string') {
        errors.push(parsed);
        continue;
      }
      entries.push({ name, ...parsed });
    }
    return { batch: true, entries, errors };
  }

  const name = singleName.trim();
  const errors: string[] = [];
  if (!name) errors.push('请填写名称');
  else if (!validName(name)) errors.push('名称不能包含 /、\\ 或 ..');
  const parsed = validateConfig(root, 'config');
  if (typeof parsed === 'string') errors.push(parsed);
  return {
    batch: false,
    entries: errors.length === 0 && typeof parsed !== 'string' ? [{ name, ...parsed }] : [],
    errors,
  };
}
