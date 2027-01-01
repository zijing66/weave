import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { MAX_DOWNLOAD_BYTES, sendBufferDownload, sendFileDownload } from '../../file-response.js';
import {
  imageTypeOf,
  iframeTypeOf,
  pdfTypeOf,
  officeTypeOf,
  BINARY_SNIFF_BYTES,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_TEXT_BYTES,
  DOCUMENT_PREVIEW_MAX_BYTES,
} from '../project-files.js';
import { handleFileCopyRoute } from '../../system-clipboard.js';
import {
  pathBases,
  projectOfSession,
  resolveSessionPath,
  sessionPathVariants,
} from './context.js';


/** 目录卡清单：目录不是字节面，回 JSON 清单（前端出图标+名称的文件夹卡）。 */
async function readSessionDirListing(
  res: ServerResponse,
  abs: string,
): Promise<void> {
  const { readdirSync } = await import('node:fs');
  let entries: { name: string; kind: 'file' | 'dir' }[];
  try {
    entries = readdirSync(abs, { withFileTypes: true })
      .slice(0, 200)
      .map((d) => ({ name: d.name, kind: d.isDirectory() ? ('dir' as const) : ('file' as const) }));
  } catch {
    entries = [];
  }
  entries.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
  sendJson(res, 200, { kind: 'dir', entries });
}

export async function readSessionPreviewFile(
  req: IncomingMessage,
  res: ServerResponse,
  abs: string,
  /** dl=1 时的原样字节面：传 rel 路径（拼 Content-Disposition 用），缺省 = 预览分派。 */
  dlRel?: string,
): Promise<boolean> {
  let info;
  try {
    info = statSync(abs);
  } catch {
    sendJson(res, 404, { error: 'Path not found' });
    return true;
  }
  if (info.isDirectory()) {
    await readSessionDirListing(res, abs);
    return true;
  }
  // 拖出/复制的字节面：不嗅探二进制、不截断；只拦「超出拖得动的体量」。
  if (dlRel !== undefined) {
    sendFileDownload(req, res, abs, path.basename(dlRel), { maxBytes: MAX_DOWNLOAD_BYTES });
    return true;
  }
  // zip：解压到 tmp（TTL 即「关闭即删」），回 JSON 清单 + 解压 key（成员读走
  // `?zip=<key>&entry=`，同一鉴权链）。
  if (/\.zip$/i.test(abs)) {
    const { createHash } = await import('node:crypto');
    const { extractZipForPreview } = await import('../../zip-preview.js');
    try {
      const entries = extractZipForPreview(abs);
      const key = createHash('sha256').update(abs).digest('hex').slice(0, 16);
      sendJson(res, 200, { kind: 'zip', key, entries });
    } catch {
      sendJson(res, 415, { error: 'Not a readable zip' });
    }
    return true;
  }
  const image = imageTypeOf(abs);
  const iframe = iframeTypeOf(abs);
  const pdf = pdfTypeOf(abs);
  const office = officeTypeOf(abs);
  const limit = pdf || office ? DOCUMENT_PREVIEW_MAX_BYTES : PREVIEW_MAX_BYTES;
  if (info.size > limit) {
    sendJson(res, 413, { error: 'File too large to preview' });
    return true;
  }
  let bytes = await readFile(abs);
  if (!image && !iframe && !pdf && !office) {
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      sendJson(res, 415, { error: 'Binary file' });
      return true;
    }
    if (bytes.length > PREVIEW_MAX_TEXT_BYTES) {
      const cut = bytes.subarray(0, PREVIEW_MAX_TEXT_BYTES);
      const nl = cut.lastIndexOf(10);
      bytes = nl > 0 ? cut.subarray(0, nl) : cut;
      res.setHeader('x-weave-truncated', '1');
    }
  }
  if (iframe) res.setHeader('content-security-policy', 'sandbox');
  res.writeHead(200, {
    'content-type': image ?? iframe ?? pdf ?? office ?? 'text/plain; charset=utf-8',
    'content-length': String(bytes.length),
    'cache-control': 'private, max-age=60',
  });
  res.end(bytes);
  return true;
}

async function handleSessionFilePreview(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  sessionId: string,
  url: URL,
): Promise<void> {
  const project = projectOfSession(res, deps, sessionId);
  if (!project) return;
  // 已解 zip 的成员文件读取（`zip=<hash16>&entry=...`）：同一鉴权链（会话归属
  // 闸已过），成员读只认解压目录里的安全名，不碰盘上任意路径。
  const zipKeyEarly = (url.searchParams.get('zip') ?? '').replace(/[^0-9a-f]/g, '');
  const zipEntryEarly = url.searchParams.get('entry');
  if (zipKeyEarly.length === 16 && zipEntryEarly) {
    const { readZipEntry } = await import('../../zip-preview.js');
    try {
      const bytes = readZipEntry(zipKeyEarly, zipEntryEarly);
      const name = zipEntryEarly.split('/').pop() ?? 'entry';
      if (url.searchParams.get('dl') === '1') {
        sendBufferDownload(req, res, bytes, name);
        return;
      }
      const image = imageTypeOf(name);
      const iframe = iframeTypeOf(name);
      const pdf = pdfTypeOf(name);
      const office = officeTypeOf(name);
      if (iframe) res.setHeader('content-security-policy', 'sandbox');
      res.writeHead(200, {
        'content-type': image ?? iframe ?? pdf ?? office ?? 'text/plain; charset=utf-8',
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=60',
      });
      res.end(bytes);
    } catch {
      sendJson(res, 404, { error: 'Zip entry not found' });
    }
    return;
  }
  const rel = (url.searchParams.get('path') ?? '').trim();
  if (!rel) {
    sendJson(res, 400, { error: 'Missing "path" query' });
    return;
  }
  // dl=1 = 拖出/复制的字节面：跳过预览分派（截断/二进制 415），原样整份回 +
  // Content-Disposition（浏览器 DownloadURL 拖出靠它认文件名）。权限闸同一套。
  const dl = url.searchParams.get('dl') === '1';
  const events = deps.hookEvents!;
  const abs = resolveSessionPath(rel, await pathBases(deps, sessionId, project));
  const inside = project.path.endsWith(path.sep)
    ? abs.startsWith(project.path)
    : abs.startsWith(project.path + path.sep) || abs === project.path;
  if (inside) {
    await readSessionPreviewFile(req, res, abs, dl ? rel : undefined);
    return;
  }
  const artifactId = (url.searchParams.get('artifact') ?? '').trim();
  const artifact = artifactId ? deps.sessionArtifacts?.getArtifact(sessionId, artifactId) : null;
  if (artifact) {
    const root = path.dirname(artifact.path);
    const insideArtifact =
      root.endsWith(path.sep) ? abs.startsWith(root) : abs.startsWith(root + path.sep) || abs === root;
    if (insideArtifact) {
      await readSessionPreviewFile(req, res, abs, dl ? rel : undefined);
      return;
    }
  }
  // 项目外：证据闸——该会话对话正文里出现过这个路径（原文或变体）才放行
  const hit = sessionPathVariants(rel, abs).some((v) => events.sessionTextContains(sessionId, v));
  if (!hit) {
    sendJson(res, 403, { error: 'Path not mentioned in this conversation; inline preview denied' });
    return;
  }
  await readSessionPreviewFile(req, res, abs, dl ? rel : undefined);
}

/**
 * 会话路径/文件路由：resolve-path、file 预览、file/copy、open-path。
 * 返回 true = 本路由认领；false = 未命中。
 */
export async function handleSessionFileRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 路径解析（对话气泡里识别出的文件/目录路径，点击时验证）：定基见
  //  `resolveSessionPath`，stat 后回绝对路径与形态。路径来自前端正则识别的
  //  纯文本片段，server 只做存在性验证——不存在的如实 404，不猜。
  const resolvePathMatch = pathname.match(/^\/sessions\/([^/]+)\/resolve-path$/);
  if (resolvePathMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(resolvePathMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const rel = (url.searchParams.get('rel') ?? '').trim();
    if (!rel) {
      sendJson(res, 400, { error: 'Missing "rel" query' });
      return true;
    }
    const abs = resolveSessionPath(rel, await pathBases(deps, sessionId, project));
    try {
      const st = statSync(abs);
      sendJson(res, 200, { path: abs, kind: st.isDirectory() ? 'dir' : 'file' });
    } catch {
      sendJson(res, 404, { error: 'Path not found' });
    }
    return true;
  }

  // ---- 气泡富预览字节面：GET ?path=<识别出的原文>（定基同 resolve-path）。 ----
  const sessionFileMatch = pathname.match(/^\/sessions\/([^/]+)\/file$/);
  if (sessionFileMatch && req.method === 'GET') {
    await handleSessionFilePreview(req, res, deps, decodeURIComponent(sessionFileMatch[1]!), url);
    return true;
  }

  // ---- 复制文件进系统剪贴板：POST { path }（本机访问专属，公共实现见
  //  system-clipboard.handleFileCopyRoute；本路由只出各自治闸：会话归属 +
  //  与 GET 面同一套定基/证据闸——路径是模型产物文本片段）。----
  const sessionCopyMatch = pathname.match(/^\/sessions\/([^/]+)\/file\/copy$/);
  if (sessionCopyMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(sessionCopyMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const bases = await pathBases(deps, sessionId, project);
    const events = deps.hookEvents!;
    return handleFileCopyRoute(req, res, (rel) => {
      const abs = resolveSessionPath(rel, bases);
      const inside = project.path.endsWith(path.sep)
        ? abs.startsWith(project.path)
        : abs.startsWith(project.path + path.sep) || abs === project.path;
      if (inside) return { abs };
      // 项目外走证据闸：路径（原文或变体）在该会话对话正文里出现过才放行
      const hit = sessionPathVariants(rel, abs).some((v) => events.sessionTextContains(sessionId, v));
      return hit ? { abs } : { status: 403, error: 'Path not mentioned in this conversation; inline preview denied' };
    });
  }

  // ---- 打开气泡里识别出的路径：POST { path }（前端渲染时识别的那段原文）。
  //  与 resolve-path 同一套定基与验证；打开走 explorer 选中语义（文件选中、
  //  目录进入）。路径是模型产物文本片段，验证后才 spawn，绝不裸开。
  const openPathMatch = pathname.match(/^\/sessions\/([^/]+)\/open-path$/);
  if (openPathMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(openPathMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    let body: { path?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { path?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    if (!rel) {
      sendJson(res, 400, { error: 'Missing "path"' });
      return true;
    }
    const abs = resolveSessionPath(rel, await pathBases(deps, sessionId, project));
    let st: import('node:fs').Stats;
    try {
      st = statSync(abs);
    } catch {
      sendJson(res, 404, { error: 'Path not found' });
      return true;
    }
    const { openInExplorer, revealInExplorer } = await import('../../opener/facade.js');
    // 目录 = 进入；文件 = 打开所在文件夹（平台支持时选中该文件）。
    if (st.isDirectory()) {
      await openInExplorer(abs);
    } else {
      await revealInExplorer(abs);
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
