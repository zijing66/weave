import type { McpServerConfig } from '../driver/assets.js';

/** MCP 配置形状校验失败；path 指向出错字段，调用方直接回显。 */
export class McpConfigValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'McpConfigValidationError';
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new McpConfigValidationError(path, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertStringMap(value: unknown, path: string, field: string): void {
  if (!isRecord(value)) fail(path, `${field} must be an object of string values`);
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') fail(`${path}.${key}`, 'must be a string');
  }
}

/** 名称进配置键（不是路径段）：拒绝空名、路径分隔符与 ..（与各 surface 的落盘闸同口径）。 */
export function assertMcpServerName(name: unknown, path = 'name'): string {
  if (typeof name !== 'string' || name.trim() === '') fail(path, 'must be a non-empty string');
  if (name.includes('/') || name.includes('\\') || name.includes('..') || /[\r\n]/.test(name)) {
    fail(path, `invalid MCP server name "${name}"`);
  }
  return name;
}

/** 校验并原样保留 MCP server 配置（stdio / HTTP 二选一；未知键不丢）。 */
export function normalizeMcpServerConfig(input: unknown, path = 'config'): McpServerConfig {
  if (!isRecord(input)) fail(path, 'must be an object');
  const cfg = input;
  if (cfg.command !== undefined) {
    if (typeof cfg.command !== 'string' || cfg.command.trim() === '') {
      fail(`${path}.command`, 'must be a non-empty string');
    }
  }
  if (cfg.url !== undefined) {
    if (typeof cfg.url !== 'string' || cfg.url.trim() === '') {
      fail(`${path}.url`, 'must be a non-empty string');
    }
  }
  const hasCommand = cfg.command !== undefined;
  const hasUrl = cfg.url !== undefined;
  if (hasCommand && hasUrl) fail(path, 'must specify either "command" or "url", not both');
  if (!hasCommand && !hasUrl) fail(path, 'must specify a non-empty "command" or "url"');
  if (cfg.args !== undefined) {
    if (!Array.isArray(cfg.args) || cfg.args.some((item) => typeof item !== 'string')) {
      fail(`${path}.args`, 'must be an array of strings');
    }
  }
  if (cfg.env !== undefined) assertStringMap(cfg.env, `${path}.env`, 'env');
  if (cfg.headers !== undefined) assertStringMap(cfg.headers, `${path}.headers`, 'headers');
  if (cfg.type !== undefined && typeof cfg.type !== 'string') fail(`${path}.type`, 'must be a string');
  if (cfg.bearerTokenEnvVar !== undefined && typeof cfg.bearerTokenEnvVar !== 'string') {
    fail(`${path}.bearerTokenEnvVar`, 'must be a string');
  }
  return { ...cfg } as unknown as McpServerConfig;
}

/** 校验 `mcpServers` 映射（key 即名称）；至少一条。 */
export function normalizeMcpServersMap(
  input: unknown,
  path = 'mcpServers',
): Record<string, McpServerConfig> {
  if (!isRecord(input)) fail(path, 'must be an object mapping server names to configs');
  const entries = Object.entries(input);
  if (entries.length === 0) fail(path, 'must contain at least one server');
  const out: Record<string, McpServerConfig> = {};
  for (const [name, config] of entries) {
    assertMcpServerName(name, `${path}.${name}`);
    out[name] = normalizeMcpServerConfig(config, `${path}.${name}`);
  }
  return out;
}
