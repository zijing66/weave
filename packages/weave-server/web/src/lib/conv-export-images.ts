import { API_BASE } from './api';
import { resolveDocRelative } from './markdown-path';

async function blobDataUrl(blob: Blob): Promise<string | null> {
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return `data:${blob.type || 'image/png'};base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}

/** Markdown 正文里的本地/相对/绝对路径图片 → 内联 data URL 表（取不到就不进表，
 *  导出页按占位文本显示）。有 docPath 时相对路径按文档目录解析；无 docPath 时
 *  交给服务端按会话 cwd/项目定基。 */
export async function collectMarkdownImages(opts: {
  sessionId: string;
  sources: readonly string[];
  docPath?: string | null;
  artifactId?: string | null;
}): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const src of opts.sources) {
    if (!src || out.has(src)) continue;
    if (/^data:image\//i.test(src)) {
      out.set(src, src);
      continue;
    }
    let url: string;
    if (/^https?:\/\//i.test(src)) {
      url = src;
    } else if (src.startsWith('//')) {
      url = `https:${src}`;
    } else {
      let local = src.trim();
      if (!local) continue;
      if (opts.docPath) {
        const resolved = resolveDocRelative(opts.docPath, local, { root: 'absolute' });
        if (!resolved) continue;
        local = resolved.path;
      }
      const clean = local.replace(/[?#].*$/, '');
      const params = new URLSearchParams({ path: clean });
      if (opts.artifactId) params.set('artifact', opts.artifactId);
      url = `${API_BASE}/sessions/${encodeURIComponent(opts.sessionId)}/file?${params.toString()}`;
    }
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!blob.type.startsWith('image/')) continue;
      const data = await blobDataUrl(blob);
      if (data) out.set(src, data);
    } catch {
      // 单张图取不到不拦导出，正文保留占位
    }
  }
  return out;
}
