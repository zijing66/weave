import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import {
  attachIgnoreMarks,
  listDirLayer,
  matchPaths,
  projectFileIndex,
  refreshDir,
} from '../project-files.js';

import {
  normalizeProjectRelativePath,
  openProjectFile,
  PathSecurityError,
  resolveRealProjectPath,
  resolveRealProjectPathSync,
  statRealProjectPath,
} from '../project-path.js';
import { projectInScope } from '../caller-scope.js';
import { handleFileCopyRoute } from '../system-clipboard.js';
import { sendFileDownload } from '../file-response.js';

/** 项目文件面共用的 scope 闸：范围外统一口径（403，不泄露项目存在性）。 */
function scopeGuard(
  res: ServerResponse,
  project: { id: number },
): boolean {
  if (projectInScope(project.id)) return true;
  sendJson(res, 403, { error: 'project outside the sharing scope of this peer' });
  return false;
}

/**
 * 项目文件数据面路由（project 维度）：文件索引（浏览/搜索）与项目根内只读预览。
 * 数据本质是项目的——session 维度的只剩「引用表达式」两扇（`/sessions/:id/ref`、
 * `/sessions/:id/refs/recognize`，文法按会话的 harness 取），仍在 path-refs.ts。
 */

/** 预览栏的字节上限（比资产读取小：预览只要头几十行，不需要整份大文件）。 */
export const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

/** 文本预览上限：编辑器扛得动更大的，但一次预览不需要整份大文件。 */
export const PREVIEW_MAX_TEXT_BYTES = 1024 * 1024;

/** PDF / Office 在线查看的字节上限（浏览器端解析/渲染，独立于文本与图片预览上限）。 */
export const DOCUMENT_PREVIEW_MAX_BYTES = 32 * 1024 * 1024;

/** 拖出/复制的单文件字节上限（dl=1）与流式下载共用同一常量。 */
export const DRAG_FILE_MAX_BYTES = 512 * 1024 * 1024;

/** 二进制嗅探窗：前这么多字节里出现 NUL 就当二进制（编辑器渲不出它，别塞乱码）。 */
export const BINARY_SNIFF_BYTES = 8192;

export { imageTypeOf, iframeTypeOf, pdfTypeOf, officeTypeOf, downloadTypeOf };

/** 列表条数：缺省 100，封顶 200。 */
function clampLimit(raw: string | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 100;
  return Math.min(200, Math.floor(n));
}

function parseDirParam(
  res: ServerResponse,
  raw: string | null,
): string | null {
  try {
    return normalizeProjectRelativePath(raw ?? '');
  } catch {
    sendJson(res, 400, { error: 'Invalid "dir" path' });
    return null;
  }
}

/** 预览的图片类型；非图返回 null（调用方回落文本/二进制分派）。 */
function imageTypeOf(relPath: string): string | null {
  const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    default:
      return null;
  }
}

/**
 * iframe 预览的类型（html/svg）。下发真实 content-type 时必须配 `sandbox`
 * 头：项目文件是任意内容，绝不能拿到 dashboard origin——纯 `sandbox`（不带任何
 * allow）= JS 不执行、opaque origin、表单/弹窗全关；CSS 与子资源（img/字体）
 * 照常加载。svg 自带 script 的场合尤其靠它。
 */
function iframeTypeOf(relPath: string): string | null {
  const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
  switch (ext) {
    case 'html':
    case 'htm':
      return 'text/html; charset=utf-8';
    case 'svg':
      return 'image/svg+xml';
    default:
      return null;
  }
}

/** PDF 走浏览器原生查看器（iframe 内联）；不带 sandbox 头，否则原生 viewer 不加载。 */
function pdfTypeOf(relPath: string): string | null {
  const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
  return ext === 'pdf' ? 'application/pdf' : null;
}

/** Office 文档（前端动态加载解析库渲染）；旧版 .doc/.ppt 仍走下载。 */
function officeTypeOf(relPath: string): string | null {
  const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
  switch (ext) {
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'xlsm':
      return 'application/vnd.ms-excel.sheet.macroEnabled.12';
    case 'xlsb':
      return 'application/vnd.ms-excel.sheet.binary.macroEnabled.12';
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    default:
      return null;
  }
}

/** 其余二进制（docx/xlsx/zip/…）：不预览，给下载（浏览器转交本地应用打开）。 */
const DOWNLOAD_TYPES: ReadonlySet<string> = new Set([
  'doc',
  'ppt',
  'zip',
  'gz',
  'tar',
  'rar',
  '7z',
  'exe',
  'dll',
  'bin',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'ico',
  'mp4',
  'mp3',
  'wav',
  'mov',
]);

function downloadTypeOf(relPath: string): string | null {
  const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
  return DOWNLOAD_TYPES.has(ext) ? 'application/octet-stream' : null;
}

/**
 * 项目文件数据面路由。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleProjectFileRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 项目文件索引：浏览 + 搜索（打开即重建的面，不常驻、不进 DataKey） ----
  const filesMatch = pathname.match(/^\/projects\/(\d+)\/files$/);
  if (filesMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(filesMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!scopeGuard(res, project)) return true;

    // 打开浏览器那一拍带 `fresh=1`：旧账先出（毫秒级）、指纹变了才后台重建，跟进请求拿新账
    const fresh = url.searchParams.get('fresh') === '1';
    const q = url.searchParams.get('q') ?? '';
    const dir = parseDirParam(res, url.searchParams.get('dir'));
    if (dir === null) return true;
    try {
      await resolveRealProjectPath(project.path, dir);
    } catch (err) {
      if (err instanceof PathSecurityError && err.reason === 'escape') {
        sendJson(res, 403, { error: 'Path escapes the project' });
        return true;
      }
      if (err instanceof PathSecurityError && err.reason === 'invalid') {
        sendJson(res, 400, { error: 'Invalid "dir" path' });
        return true;
      }
    }
    const limit = clampLimit(url.searchParams.get('limit'));

    // 浏览模式（无 q）：**纯文件系统单层枚举**——一次 readdir 列当前目录直接
    // 子项，不递归、不依赖 git、不做 ignore 过滤（着色见 `ignored` 字段）。
    // 这一层不碰全树索引：冷项目首屏不再背整棵构建（业界同款分面——浏览惰性
    // 逐层，全量索引只服务搜索）。顺手让索引在后台预热（有旧账走增量、真冷
    // 才全扫），搜索框用的时候就有账了。
    if (!q.trim()) {
      const entries = await listDirLayer(project.path, dir);
      // 着色是叠加信息：check-ignore 拿不到（非 git 目录 / 没装 git）就不着色
      await attachIgnoreMarks(project.path, dir, entries);
      void (fresh
        ? projectFileIndex(project.id, project.path, { fresh: true })
        : Promise.resolve()
      ).catch(() => {});
      const enriched = await Promise.all(
        entries.slice(0, limit).map(async (e) => {
          const located =
            e.kind === 'file'
              ? await statRealProjectPath(project.path, e.path).catch(() => null)
              : null;
          return {
            path: e.path,
            name: e.path.slice(e.path.lastIndexOf('/') + 1),
            kind: e.kind,
            ...(e.ignored ? { ignored: e.ignored } : {}),
            ...(e.head ? { head: e.head } : {}),
            ...(e.symlink ? { symlink: true } : {}),
            ...(located ? { size: located.stat.size, mtime: located.stat.mtime.toISOString() } : {}),
          };
        }),
      );
      sendJson(res, 200, {
        root: project.path,
        dir,
        total: entries.length,
        capped: false,
        // 搜索面才用得上的索引状态：冷项目没建时如实说（前端搜索提示可据此置灰）
        truncated: false,
        entries: enriched,
      });
      return true;
    }

    // 搜索模式：全树索引（有旧账先端、指纹变了后台重建——`projectFileIndex`
    // 自己管），`dir` 子树内按名字模糊匹配，不带 size/mtime（100 条 stat 每键一次太贵）
    const index = await projectFileIndex(project.id, project.path, { fresh });
    const { hits, total, capped } = await matchPaths(index, q, limit, dir);
    sendJson(res, 200, {
      root: project.path,
      dir,
      total,
      capped,
      truncated: index.truncated,
      entries: hits.map((h) => ({
        path: h.path,
        name: h.path.slice(h.path.lastIndexOf('/') + 1),
        kind: h.kind,
        ranges: h.ranges,
        ...(index.submodules[h.path] ? { head: index.submodules[h.path] } : {}),
      })),
    });
    return true;
  }

  // ---- 手动定向重建：只重扫 `dir` 子树（文件浏览器「刷新索引」按钮，懒语义） ----
  const refreshMatch = pathname.match(/^\/projects\/(\d+)\/files\/refresh-dir$/);
  if (refreshMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(refreshMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!scopeGuard(res, project)) return true;
    const dir = parseDirParam(res, url.searchParams.get('dir'));
    if (dir === null) return true;
    const index = await refreshDir(project.id, project.path, dir);
    sendJson(res, 200, {
      root: project.path,
      dir,
      at: index.at,
      truncated: index.truncated,
      files: index.files.length,
    });
    return true;
  }

  // ---- 项目根内的只读预览：字节流 ----
  // 收窄 = 项目根 containment + 大小上限 + Content-Type 白名单。分派：图片 /
  // iframe 型（html·svg·pdf，恒配 sandbox 头——绝不让项目文件拿到 dashboard
  // origin）/ 下载型（docx 等 octet-stream + attachment，转交本地应用）/ 文本
  // （text/plain 给编辑器）。
  const fileMatch = pathname.match(/^\/projects\/(\d+)\/file$/);
  if (fileMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(fileMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!scopeGuard(res, project)) return true;
    const relPath = url.searchParams.get('path');
    if (!relPath) {
      sendJson(res, 400, { error: 'Missing "path" query parameter' });
      return true;
    }
    let opened;
    try {
      opened = await openProjectFile(project.path, relPath);
    } catch (err) {
      if (err instanceof PathSecurityError) {
        sendJson(res, err.reason === 'not_found' ? 404 : 403, {
          error: err.reason === 'not_found' ? 'File not found' : 'Path escapes the project',
        });
        return true;
      }
      sendJson(res, 500, { error: 'Unable to read file' });
      return true;
    }
    try {
      const info = opened.stat;
      if (!info.isFile()) {
        sendJson(res, 404, { error: 'Not a file' });
        return true;
      }
      // dl=1 = 拖出/复制的字节面：跳过预览分派（截断/二进制 415），原样整份回 +
      // Content-Disposition（浏览器 DownloadURL 拖出靠它认文件名）。权限闸同一套。
      if (url.searchParams.get('dl') === '1') {
        sendFileDownload(req, res, opened.abs, path.basename(relPath), { maxBytes: DRAG_FILE_MAX_BYTES });
        return true;
      }
      const image = imageTypeOf(relPath);
      const iframe = iframeTypeOf(relPath);
      const pdf = pdfTypeOf(relPath);
      const office = officeTypeOf(relPath);
      const download = downloadTypeOf(relPath);
      const limit = pdf || office ? DOCUMENT_PREVIEW_MAX_BYTES : PREVIEW_MAX_BYTES;
      if (info.size > limit) {
        sendJson(res, 413, { error: 'File too large to preview' });
        return true;
      }
      let bytes = await opened.handle.readFile();
      if (!image && !iframe && !pdf && !office && !download) {
        // 二进制（NUL 打头那种）不给编辑器：CM 渲出来是一片乱码占位符，不如明说没有预览
        if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
          sendJson(res, 415, { error: 'Binary file' });
          return true;
        }
        // 文本按上限截断，且切在行边界上——切在半个字符里会让整段变成替换符
        if (bytes.length > PREVIEW_MAX_TEXT_BYTES) {
          const cut = bytes.subarray(0, PREVIEW_MAX_TEXT_BYTES);
          const nl = cut.lastIndexOf(10);
          bytes = nl > 0 ? cut.subarray(0, nl) : cut;
          res.setHeader('x-weave-truncated', '1');
        }
      }
      if (iframe) res.setHeader('content-security-policy', 'sandbox');
      if (download) {
        res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURI(path.basename(relPath))}`);
      }
      res.writeHead(200, {
        'content-type': image ?? iframe ?? pdf ?? office ?? download ?? 'text/plain; charset=utf-8',
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=60',
      });
      res.end(bytes);
      return true;
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  // ---- 复制文件进系统剪贴板：POST { path }。本机访问专属（公共实现见
  //  system-clipboard.handleFileCopyRoute）；本路由只出 scope 闸 + 项目根
  //  containment（与 GET 面同一套）。----
  const fileCopyMatch = pathname.match(/^\/projects\/(\d+)\/file\/copy$/);
  if (fileCopyMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(fileCopyMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!scopeGuard(res, project)) return true;
    return handleFileCopyRoute(req, res, (relPath) => {
      try {
        return { abs: resolveRealProjectPathSync(project.path, relPath).real };
      } catch {
        return { status: 403, error: 'Path escapes the project' };
      }
    });
  }

  return false;
}
