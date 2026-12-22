import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Harness } from '@weavecode/core';
import type { McpServerConfig, WidgetRef, WidgetCallRow } from '@weavecode/harness';
import { readMcpRows, type McpToolRow } from '../../install/mcp-rows.js';
import { getWidgetsCacheDir } from '../../db/paths.js';
import { listMcpTools, readMcpResourceWithMeta, callMcpTool as callToolViaClient } from '../mcp/client.js';
import type { McpToolListEntry } from '../mcp/client.js';
import { connectDomainsOf, widgetMetaOf } from '../mcp/widget-meta.js';

/**
 * widget 绑定解析 + HTML 缓存（server 侧公共管线）：
 * 载体自带 widget 声明的（codex）直接用；转录不落 _meta 的（claude 实测定案）
 * 由 daemon 对 MCP server 做 tools/list 补齐。HTML 是确定性可重取产物 →
 * cache 档落盘，`sha256(resourceUri).html` 文件名寻址。
 */

const BINDING_TTL_MS = 5 * 60 * 1000;
/** HTML 缓存有效期：过了就重 read（server 更新了 UI 能跟到）。 */
const HTML_TTL_MS = 5 * 60 * 1000;

interface CachedTools {
  fingerprint: string;
  fetchedAt: number;
  tools: McpToolListEntry[];
  failed?: boolean;
}

interface CachedHtml {
  html: string;
  mtimeMs: number;
  connectDomains: string[];
}

const toolsCache = new Map<string, CachedTools>();
const toolsInflight = new Map<string, Promise<McpToolListEntry[]>>();

/** 工具名归一：Claude 转录会把点号等字符折成下划线（serial.status.read → serial_status_read）。 */
export function normalizedToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** 配置指纹：MCP 配置行原样序列化——配置变了（url/命令/headers/env）缓存即失效。 */
function fingerprintOf(rows: Array<{ detail: McpServerConfig }>): string {
  return createHash('sha256').update(JSON.stringify(rows.map((r) => r.detail))).digest('hex');
}

function matchToolEntry(tools: McpToolListEntry[], name: string): McpToolListEntry | null {
  const exact = tools.filter((t) => t.name === name);
  if (exact.length > 0) return exact[0]!;
  const norm = normalizedToolName(name);
  const matches = tools.filter((t) => normalizedToolName(t.name) === norm);
  return matches.length === 1 ? matches[0]! : null;
}

async function toolsOf(
  harness: Harness,
  server: string,
  cfg: McpServerConfig,
  projectPath: string,
): Promise<McpToolListEntry[]> {
  const fingerprint = fingerprintOf([{ detail: cfg }]);
  const key = `${harness}\u0000${projectPath}\u0000${server}`;
  const cached = toolsCache.get(key);
  const ttl = cached?.failed ? 15_000 : BINDING_TTL_MS;
  if (cached && cached.fingerprint === fingerprint && Date.now() - cached.fetchedAt < ttl) {
    return cached.tools;
  }
  const inflightKey = `${key}\u0000${fingerprint}`;
  const pending = toolsInflight.get(inflightKey);
  if (pending) return pending;
  const fetch = listMcpTools(server, cfg)
    .then((tools) => {
      toolsCache.set(key, { fingerprint, fetchedAt: Date.now(), tools });
      return tools;
    })
    .catch(() => {
      toolsCache.set(key, { fingerprint, fetchedAt: Date.now(), tools: [], failed: true });
      return [] as McpToolListEntry[];
    })
    .finally(() => {
      toolsInflight.delete(inflightKey);
    });
  toolsInflight.set(inflightKey, fetch);
  return fetch;
}

/**
 * 按工具键查 widget 声明：tools/list 按 server 缓存（TTL + 配置指纹双闸），
 * 精确名优先、归一后唯一命中次之。拉不到 → null（渲染降级占位，不猜）。
 */
async function widgetRefOf(
  harness: Harness,
  server: string,
  tool: string,
  projectPath: string,
): Promise<{ widget: WidgetRef | null; canonicalTool: string } | null> {
  let rows: McpToolRow[] = [];
  try {
    rows = (await readMcpRows(projectPath)).filter((row) => row.harness === harness);
  } catch {
    return null;
  }
  const cfg = rows.find((r) => r.key === server)?.detail;
  if (!cfg) return null;
  const tools = await toolsOf(harness, server, cfg, projectPath);
  const entry = matchToolEntry(tools, tool);
  if (!entry) return { widget: null, canonicalTool: tool };
  return { widget: widgetMetaOf(entry.meta), canonicalTool: entry.name };
}

export interface WidgetBinding {
  callId: string;
  server: string;
  tool: string;
  /** 绑定不出的调用 null（降级占位）。 */
  widget: WidgetRef | null;
  input: unknown;
  status: 'ok' | 'error' | null;
  output: unknown;
}

/**
 * 给一批载体调用补 widget 绑定：`call.widget` 非空时仍查 tools/list 补
 * cardTools/canonical 名（查不到就保留载体声明）；否则查缓存/现拉。
 */
export async function resolveBindings(
  calls: WidgetCallRow[],
  harness: Harness,
  projectPath: string,
): Promise<WidgetBinding[]> {
  return Promise.all(
    calls.map(async (call) => {
      const looked = await widgetRefOf(harness, call.server, call.tool, projectPath);
      const widget = call.widget
        ? looked?.widget?.cardTools
          ? { ...call.widget, cardTools: looked.widget.cardTools }
          : call.widget
        : looked?.widget ?? null;
      return {
        callId: call.callId,
        server: call.server,
        tool: looked?.canonicalTool ?? call.tool,
        widget,
        input: call.input,
        status: call.status,
        output: call.output,
      };
    }),
  );
}

export function widgetCacheFileOf(resourceUri: string, scope = ''): string {
  const key = scope ? `${scope}\u0000${resourceUri}` : resourceUri;
  return `${createHash('sha256').update(key).digest('hex')}.html`;
}

function metaFileOf(htmlFile: string): string {
  return htmlFile.replace(/\.html$/, '.meta.json');
}

async function cachedHtmlOf(resourceUri: string, scope: string): Promise<CachedHtml | null> {
  const dir = getWidgetsCacheDir();
  const file = path.join(dir, widgetCacheFileOf(resourceUri, scope));
  try {
    const stat = await fsp.stat(file);
    const html = await fsp.readFile(file, 'utf8');
    let connectDomains: string[] = [];
    try {
      const meta = JSON.parse(await fsp.readFile(metaFileOf(file), 'utf8')) as { connectDomains?: unknown };
      connectDomains = Array.isArray(meta.connectDomains)
        ? meta.connectDomains.filter((v): v is string => typeof v === 'string')
        : [];
    } catch {
      connectDomains = [];
    }
    return { html, mtimeMs: Math.floor(stat.mtimeMs), connectDomains };
  } catch {
    return null;
  }
}

async function writeCachedHtml(resourceUri: string, scope: string, html: string, meta: unknown): Promise<number> {
  const dir = getWidgetsCacheDir();
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, widgetCacheFileOf(resourceUri, scope));
  const connectDomains = connectDomainsOf(meta);
  await fsp.writeFile(file, html, 'utf8');
  await fsp.writeFile(metaFileOf(file), JSON.stringify({ connectDomains }), 'utf8');
  const stat = await fsp.stat(file);
  return Math.floor(stat.mtimeMs);
}

/** 取 widget HTML：缓存有效期内直用；过期/缺失走 daemon client 重 read 并落盘。 */
export async function widgetHtmlOf(
  resourceUri: string,
  cfg: McpServerConfig,
  serverName: string,
  scope = '',
): Promise<CachedHtml | null> {
  const cached = await cachedHtmlOf(resourceUri, scope);
  if (cached && Date.now() - cached.mtimeMs < HTML_TTL_MS) return cached;
  try {
    const res = await readMcpResourceWithMeta(serverName, cfg, resourceUri);
    const mtimeMs = await writeCachedHtml(resourceUri, scope, res.html, res.meta);
    return { html: res.html, mtimeMs, connectDomains: connectDomainsOf(res.meta) };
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
