import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Harness } from '@weavecode/core';
import type { McpServerConfig, WidgetRef, WidgetCallRow } from '@weavecode/harness';
import { readMcpRows, type McpToolRow } from '../../install/mcp-rows.js';
import { getWidgetsCacheDir } from '../../db/paths.js';
import { listMcpTools, readMcpResource, callMcpTool as callToolViaClient } from '../mcp/client.js';
import { widgetMetaOf } from '../mcp/widget-meta.js';

/**
 * widget 绑定解析 + HTML 缓存（server 侧公共管线）：
 * 载体自带 widget 声明的（codex）直接用；转录不落 _meta 的（claude 实测定案）
 * 由 daemon 对 MCP server 做 tools/list 补齐。HTML 是确定性可重取产物 →
 * cache 档落盘，`sha256(resourceUri).html` 文件名寻址。
 */

const BINDING_TTL_MS = 5 * 60 * 1000;
/** HTML 缓存有效期：过了就重 read（server 更新了 UI 能跟到）。 */
const HTML_TTL_MS = 5 * 60 * 1000;

interface CachedBinding {
  widget: WidgetRef | null;
  fingerprint: string;
  fetchedAt: number;
}

const bindingCache = new Map<string, CachedBinding>();

/** 绑定缓存键。 */
function bindingKey(harness: Harness, server: string, tool: string): string {
  return `${harness}\u0000${server}\u0000${tool}`;
}

/** 配置指纹：MCP 配置行原样序列化——配置变了（url/命令/headers/env）缓存即失效。 */
function fingerprintOf(rows: Array<{ detail: McpServerConfig }>): string {
  return createHash('sha256').update(JSON.stringify(rows.map((r) => r.detail))).digest('hex');
}

/**
 * 按工具键查 widget 声明：绑定缓存（TTL + 配置指纹双闸）→ 未命中现拉
 * tools/list。拉不到 → null（渲染降级占位，不猜）。
 */
async function widgetRefOf(
  harness: Harness,
  server: string,
  tool: string,
  projectPath: string,
): Promise<WidgetRef | null> {
  let rows: McpToolRow[] = [];
  try {
    rows = (await readMcpRows(projectPath)).filter((row) => row.harness === harness);
  } catch {
    return null;
  }
  const cfg = rows.find((r) => r.key === server)?.detail;
  if (!cfg) return null;
  const fingerprint = fingerprintOf([{ detail: cfg }]);
  const cached = bindingCache.get(bindingKey(harness, server, tool));
  if (cached && cached.fingerprint === fingerprint && Date.now() - cached.fetchedAt < BINDING_TTL_MS) {
    return cached.widget;
  }
  let widget: WidgetRef | null = null;
  try {
    const tools = await listMcpTools(server, cfg);
    const entry = tools.find((t) => t.name === tool);
    widget = entry ? widgetMetaOf(entry.meta) : null;
  } catch {
    widget = null;
  }
  bindingCache.set(bindingKey(harness, server, tool), { widget, fingerprint, fetchedAt: Date.now() });
  return widget;
}

export interface WidgetBinding {
  callId: string;
  server: string;
  tool: string;
  /** 绑定不出的调用 null（降级占位）。 */
  widget: WidgetRef | null;
}

/**
 * 给一批载体调用补 widget 绑定：`call.widget` 非空直用（codex），否则查缓存/
 * 现拉。逐调用独立——一个 server 掉线不影响其余。
 */
export async function resolveBindings(
  calls: WidgetCallRow[],
  harness: Harness,
  projectPath: string,
): Promise<WidgetBinding[]> {
  return Promise.all(
    calls.map(async (call) => ({
      callId: call.callId,
      server: call.server,
      tool: call.tool,
      widget: call.widget ?? (await widgetRefOf(harness, call.server, call.tool, projectPath)),
    })),
  );
}

export function widgetCacheFileOf(resourceUri: string): string {
  return `${createHash('sha256').update(resourceUri).digest('hex')}.html`;
}

async function cachedHtmlOf(resourceUri: string): Promise<{ html: string; mtimeMs: number } | null> {
  const file = path.join(getWidgetsCacheDir(), widgetCacheFileOf(resourceUri));
  try {
    const stat = await fsp.stat(file);
    const html = await fsp.readFile(file, 'utf8');
    return { html, mtimeMs: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  }
}

async function writeCachedHtml(resourceUri: string, html: string): Promise<number> {
  const dir = getWidgetsCacheDir();
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, widgetCacheFileOf(resourceUri));
  await fsp.writeFile(file, html, 'utf8');
  const stat = await fsp.stat(file);
  return Math.floor(stat.mtimeMs);
}

/** 取 widget HTML：缓存有效期内直用；过期/缺失走 daemon client 重 read 并落盘。 */
export async function widgetHtmlOf(
  resourceUri: string,
  cfg: McpServerConfig,
  serverName: string,
): Promise<{ html: string; mtimeMs: number } | null> {
  const cached = await cachedHtmlOf(resourceUri);
  if (cached && Date.now() - cached.mtimeMs < HTML_TTL_MS) return cached;
  try {
    const html = await readMcpResource(serverName, cfg, resourceUri);
    const mtimeMs = await writeCachedHtml(resourceUri, html);
    return { html, mtimeMs };
  } catch {
    return cached; // 拉不到就交旧缓存（可能过期，好过没有）
  }
}

/** 某 harness 项目档里一个 MCP server 的连接配置；未配置 → null。 */
export async function widgetServerConfigOf(
  harness: Harness,
  server: string,
  projectPath: string,
): Promise<McpServerConfig | null> {
  try {
    return (
      (await readMcpRows(projectPath))
        .filter((row) => row.harness === harness)
        .find((row) => row.key === server)?.detail ?? null
    );
  } catch {
    return null;
  }
}

/** 经 daemon client 调一次工具（结构化结果原样返回，裁剪归调用方）。 */
export async function callMcpTool(
  serverName: string,
  cfg: McpServerConfig,
  tool: string,
  args: unknown,
): Promise<unknown> {
  return callToolViaClient(serverName, cfg, tool, args);
}
