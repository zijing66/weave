import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { McpServerConfig } from '@weavecode/harness';

/**
 * daemon 作为 MCP 客户端的通道（widget 绑定解析与 HTML 拉取的唯一入口）：
 * 按需短连接——握手 → 一发一收 → 即拆，照 codex app-server 短命进程先例
 * （低频读不值得常驻池的崩溃恢复成本，靠调用方缓存摊薄）。server 配置本体
 * （stdio/http 连接形）来自各 harness 的 AssetSurface.mcpRead，本模块只消费
 * 通用形，不认识任何落盘表示法。
 */

const CONNECT_TIMEOUT_MS = 10_000;

export interface McpToolListEntry {
  name: string;
  /** tools/list 原样 _meta（widget 声明解析归 widget-meta.ts）。 */
  meta: unknown;
  /** tools/list 原样工具定义（供 View 的 tools/list 代理转发）。 */
  tool: Record<string, unknown>;
}

export class McpClientError extends Error {}

function bearerHeaders(cfg: McpServerConfig): Record<string, string> {
  if ('command' in cfg) return {};
  const headers = { ...cfg.headers };
  if (cfg.bearerTokenEnvVar) {
    const token = process.env[cfg.bearerTokenEnvVar];
    if (token) headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

function connectTimeout(name: string): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(
      () => reject(new McpClientError(`MCP server "${name}" timed out`)),
      CONNECT_TIMEOUT_MS,
    ).unref();
  });
}

/** 握手 → 执行 → 关闭的模板：传输差异全部收在 build 里。 */
async function withClient<T>(
  name: string,
  cfg: McpServerConfig,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const timeout = connectTimeout(name);
  const client = new Client({ name: 'weave', version: '1.0.0' });
  const transport =
    'command' in cfg
      ? new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env: { ...process.env, ...cfg.env } as Record<string, string>,
          stderr: 'ignore',
        })
      : new StreamableHTTPClientTransport(new URL(cfg.url), {
          requestInit: { headers: bearerHeaders(cfg) },
        });
  try {
    await Promise.race([client.connect(transport), timeout]);
    return await Promise.race([run(client), timeout]);
  } finally {
    await client.close().catch(() => {});
  }
}

/** 该 server 的工具清单（带原样 _meta）；失败抛 McpClientError。 */
export async function listMcpTools(name: string, cfg: McpServerConfig): Promise<McpToolListEntry[]> {
  return withClient(name, cfg, async (client) => {
    const res = await client.listTools();
    return (res.tools ?? []).map((t) => {
      const tool = t as unknown as Record<string, unknown>;
      return { name: t.name, meta: tool._meta ?? null, tool };
    });
  });
}

function isWidgetHtmlMime(mimeType: unknown): boolean {
  if (mimeType == null) return true;
  if (typeof mimeType !== 'string') return false;
  const mime = mimeType.trim().toLowerCase();
  return mime === 'text/html' || mime === 'text/html+mcp' || mime.startsWith('text/html;');
}

/** 读 ui:// 资源正文与内容级 _meta（CSP connectDomains 等）；失败抛 McpClientError。 */
export async function readMcpResourceWithMeta(
  name: string,
  cfg: McpServerConfig,
  uri: string,
): Promise<{ html: string; meta: unknown }> {
  return withClient(name, cfg, async (client) => {
    const res = await client.readResource({ uri });
    const content = res.contents.find(
      (c) =>
        typeof (c as { text?: unknown }).text === 'string' &&
        (c as { text: string }).text.length > 0 &&
        isWidgetHtmlMime((c as { mimeType?: unknown }).mimeType),
    ) as { text: string; _meta?: unknown } | undefined;
    if (!content) throw new McpClientError(`resource "${uri}" has no HTML text content`);
    const meta =
      content._meta && typeof content._meta === 'object'
        ? content._meta
        : (res as { _meta?: unknown })._meta ?? null;
    return { html: content.text, meta };
  });
}

/** 读资源字节（text 或 base64 blob）；供 `ui/download-file` 解析 resource_link。 */
export async function readMcpResourceBytes(
  name: string,
  cfg: McpServerConfig,
  uri: string,
): Promise<{ data: Buffer; mimeType: string | null }> {
  return withClient(name, cfg, async (client) => {
    const res = await client.readResource({ uri });
    const content = res.contents.find((c) => {
      const item = c as { text?: unknown; blob?: unknown };
      return typeof item.text === 'string' || typeof item.blob === 'string';
    }) as { text?: string; blob?: string; mimeType?: string } | undefined;
    if (!content) throw new McpClientError(`resource "${uri}" has no content`);
    const data = typeof content.blob === 'string'
      ? Buffer.from(content.blob, 'base64')
      : Buffer.from(content.text ?? '', 'utf8');
    return { data, mimeType: typeof content.mimeType === 'string' ? content.mimeType : null };
  });
}

/** 读 ui:// 资源正文（text）；失败抛 McpClientError。 */
export async function readMcpResource(
  name: string,
  cfg: McpServerConfig,
  uri: string,
): Promise<string> {
  return (await readMcpResourceWithMeta(name, cfg, uri)).html;
}

/** 调一次工具；结构化与文本内容拼成中立形状返回。 */
export async function callMcpTool(
  name: string,
  cfg: McpServerConfig,
  tool: string,
  args: unknown,
): Promise<unknown> {
  return withClient(name, cfg, async (client) => {
    const res = await client.callTool({ name: tool, arguments: (args ?? {}) as Record<string, unknown> });
    return res;
  });
}
