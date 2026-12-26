import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { Harness } from '@weavecode/core';
import type { McpServerConfig, WidgetDisplayMode, WidgetRef, WidgetCallRow } from '@weavecode/harness';
import { readMcpRows, type McpToolRow } from '../../install/mcp-rows.js';
import { getWidgetsCacheDir } from '../../db/paths.js';
import { listMcpTools, readMcpResourceWithMeta, callMcpTool as callToolViaClient } from '../mcp/client.js';
import type { McpToolListEntry } from '../mcp/client.js';
import { connectDomainsOf, displayModeOf, displayModesOf, toolVisibilityOf, widgetMetaOf } from '../mcp/widget-meta.js';

/**
 * widget 绑定解析 + HTML 缓存（server 侧公共管线）：
 * 标准绑定点 = tools/list 工具定义 `_meta.ui.resourceUri`；宿主结果自带证据
 * （claude = `mcpMeta._meta.ui.resourceUri`，codex = `mcpAppUi`）仅在声明查不到时
 * 兜底（tools/list 不可达/未配置）。HTML 是确定性可重取产物 → cache 档落盘，
 * `sha256(resourceUri).html` 文件名寻址。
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
  availableDisplayModes: WidgetDisplayMode[];
  preferredDisplayMode: WidgetDisplayMode | null;
}

const DISPLAY_MODES: readonly WidgetDisplayMode[] = ['inline', 'fullscreen', 'pip'];
const isDisplayMode = (v: unknown): v is WidgetDisplayMode =>
  typeof v === 'string' && (DISPLAY_MODES as readonly string[]).includes(v);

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

async function readHarnessMcpRows(harness: Harness, projectPath: string): Promise<McpToolRow[]> {
  try {
    return (await readMcpRows(projectPath)).filter((row) => row.harness === harness);
  } catch {
    return [];
  }
}

async function toolEntryOf(
  harness: Harness,
  server: string,
  tool: string,
  projectPath: string,
  rows?: readonly McpToolRow[],
): Promise<{ entry: McpToolListEntry | null; canonicalTool: string } | null> {
  const list = rows ?? (await readHarnessMcpRows(harness, projectPath));
  const cfg = list.find((r) => r.key === server)?.detail;
  if (!cfg) return null;
  const tools = await toolsOf(harness, server, cfg, projectPath);
  const entry = matchToolEntry(tools, tool);
  return { entry, canonicalTool: entry?.name ?? tool };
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
  rows?: readonly McpToolRow[],
): Promise<{ widget: WidgetRef | null; canonicalTool: string } | null> {
  const looked = await toolEntryOf(harness, server, tool, projectPath, rows);
  if (!looked) return null;
  return {
    widget: looked.entry ? widgetMetaOf(looked.entry.meta) : null,
    canonicalTool: looked.canonicalTool,
  };
}

/**
 * View 工具调用授权（SEP-1865）：工具 `_meta.ui.visibility` 必须含 `"app"`
 * （缺省双可见；非法/空数组 fail closed）；同名解析出 canonical 工具名。
 */
export async function appCallableToolOf(
  harness: Harness,
  server: string,
  tool: string,
  projectPath: string,
): Promise<{ canonicalTool: string; allowed: boolean } | null> {
  const looked = await toolEntryOf(harness, server, tool, projectPath);
  if (!looked) return null;
  return {
    canonicalTool: looked.canonicalTool,
    allowed: looked.entry ? toolVisibilityOf(looked.entry.meta).includes('app') : false,
  };
}

/** View 的 `tools/list` 代理：只吐 tools/list 里 visibility 含 app 的工具定义。 */
export async function appToolsOf(
  harness: Harness,
  server: string,
  projectPath: string,
): Promise<Record<string, unknown>[] | null> {
  let rows: McpToolRow[] = [];
  try {
    rows = (await readMcpRows(projectPath)).filter((row) => row.harness === harness);
  } catch {
    return null;
  }
  const cfg = rows.find((r) => r.key === server)?.detail;
  if (!cfg) return null;
  const tools = await toolsOf(harness, server, cfg, projectPath);
  return tools
    .filter((entry) => toolVisibilityOf(entry.meta).includes('app'))
    .map((entry) => entry.tool);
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
  /** 该调用实例已由用户完成一次提交（只读封口）；由路由从 widget_instances 账补。 */
  consumed?: boolean;
  consumedAt?: string | null;
  consumedSummary?: string | null;
}

/**
 * 给一批载体调用补 widget 绑定与工具声明信息：标准绑定点 = tools/list 的工具
 * 定义 `_meta.ui.resourceUri`（规范 SEP-1865），查不到才回落宿主结果证据
 * （claude = `mcpMeta._meta.ui.resourceUri`，codex = `mcpAppUi`）。工具名归一后
 * 的 canonical 名与显示元一并返回。
 */
export async function resolveBindings(
  calls: WidgetCallRow[],
  harness: Harness,
  projectPath: string,
): Promise<WidgetBinding[]> {
  const rows = await readHarnessMcpRows(harness, projectPath);
  return Promise.all(
    calls.map(async (call) => {
      const looked = await widgetRefOf(harness, call.server, call.tool, projectPath, rows);
      const decl = looked?.widget ?? null;
      const evidence = call.widget;
      const base = decl ?? evidence;
      const widget = base
        ? {
            ...base,
            displayMode: decl?.displayMode ?? evidence?.displayMode ?? base.displayMode,
          }
        : null;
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
    let availableDisplayModes: WidgetDisplayMode[] = [];
    let preferredDisplayMode: WidgetDisplayMode | null = null;
    try {
      const meta = JSON.parse(await fsp.readFile(metaFileOf(file), 'utf8')) as {
        connectDomains?: unknown;
        availableDisplayModes?: unknown;
        preferredDisplayMode?: unknown;
      };
      connectDomains = Array.isArray(meta.connectDomains)
        ? meta.connectDomains.filter((v): v is string => typeof v === 'string')
        : [];
      availableDisplayModes = Array.isArray(meta.availableDisplayModes)
        ? meta.availableDisplayModes.filter(isDisplayMode)
        : [];
      preferredDisplayMode = isDisplayMode(meta.preferredDisplayMode) ? meta.preferredDisplayMode : null;
    } catch {
      connectDomains = [];
    }
    return {
      html,
      mtimeMs: Math.floor(stat.mtimeMs),
      connectDomains,
      availableDisplayModes,
      preferredDisplayMode,
    };
  } catch {
    return null;
  }
}

async function writeCachedHtml(resourceUri: string, scope: string, html: string, meta: unknown): Promise<number> {
  const dir = getWidgetsCacheDir();
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, widgetCacheFileOf(resourceUri, scope));
  const connectDomains = connectDomainsOf(meta);
  const availableDisplayModes = displayModesOf(meta);
  const preferredDisplayMode =
    meta && typeof meta === 'object' ? displayModeOf(meta as Record<string, unknown>) : null;
  await fsp.writeFile(file, html, 'utf8');
  await fsp.writeFile(
    metaFileOf(file),
    JSON.stringify({ connectDomains, availableDisplayModes, preferredDisplayMode }),
    'utf8',
  );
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
    return {
      html: res.html,
      mtimeMs,
      connectDomains: connectDomainsOf(res.meta),
      availableDisplayModes: displayModesOf(res.meta),
      preferredDisplayMode:
        res.meta && typeof res.meta === 'object' ? displayModeOf(res.meta as Record<string, unknown>) : null,
    };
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
