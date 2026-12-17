import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** 未认证时的浏览器导航（SPA 深链/登录页）：回 HTML 外壳而不是 401 JSON。 */
export function isNavigationRequest(req: IncomingMessage, pathname: string): boolean {
  if (req.method !== 'GET') return false;
  if (!(req.headers.accept ?? '').includes('text/html')) return false;
  return pathname === '/' || !path.extname(pathname);
}

/**
 * 静态件的缓存口径：`/assets/` 下是 vite 的内容哈希文件名（内容不变则名不变），
 * 可长缓存；其余（index.html、sw.js、图标）名字恒定而内容会变——尤其是 sw.js
 * 被长缓存会让 Web Push 的更新卡死在旧版，一律 no-cache（走 ETag 协商）。
 */
function setStaticCache(res: ServerResponse, pathname: string): void {
  res.setHeader(
    'cache-control',
    pathname.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  );
}

/** Serve a static file from `staticDir`, falling back to index.html (SPA). */
export function serveStatic(res: ServerResponse, pathname: string, staticDir: string): void {
  const safe = path.normalize(pathname).replace(/^([/\\]\.\.[/\\])+/, '');
  const filePath = path.join(staticDir, safe);
  if (!filePath.startsWith(staticDir)) {
    res.statusCode = 403;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (!err && stat.isFile()) {
      res.setHeader('content-type', mime(filePath));
      setStaticCache(res, pathname);
      res.setHeader('content-length', String(stat.size));
      fs.createReadStream(filePath).pipe(res);
      return;
    }
    // SPA fallback for non-file routes.
    fs.readFile(path.join(staticDir, 'index.html'), (e, data) => {
      if (e) {
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.setHeader('cache-control', 'no-cache');
      res.end(data);
    });
  });
}

function mime(filePath: string): string {
  if (filePath.endsWith('.js')) return 'text/javascript';
  if (filePath.endsWith('.css')) return 'text/css';
  if (filePath.endsWith('.html')) return 'text/html';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.json')) return 'application/json';
  // PWA manifest：类型不对（octet-stream）时 Chrome 会拒绝安装，仍不影响页面访问。
  if (filePath.endsWith('.webmanifest')) return 'application/manifest+json';
  return 'application/octet-stream';
}

