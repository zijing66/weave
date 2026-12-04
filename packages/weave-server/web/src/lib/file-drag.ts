/**
 * OS 级文件拖出（拖到资源管理器 / 聊天软件发送框）。两条互补通道：
 * - `DownloadURL` MIME：Chromium 在 drop 落地把该 URL 的响应落成临时文件、再以
 *   系统文件拖（CF_HDROP）转交——资源管理器/桌面都收。但它是**延迟渲染**（拖起
 *   时文件还不存在），许多应用的输入框在 dragover 阶段就问文件格式、问不到即
 *   亮禁止。
 * - 真 File 条目（`dt.items.add(File)`）：即时可用，dragover 阶段问得到 → 应用
 *   放行。但 dragstart 返回后 DataTransfer 只读，字节必须**提前**在手——pointerdown
 *   （拖拽必然的前奏）预热缓存，dragstart 时已到手就一并装上。
 * 小文件（≤ FILE_ITEM_CAP）双通道齐发；大文件只有 DownloadURL。Firefox 不支持
 * DownloadURL，只装路径文本兜底。
 */

/** 会话文件端点的拖出 URL（dl=1 = 原样整份字节 + Content-Disposition）。 */
export function sessionFileDragUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/file?dl=1&path=${encodeURIComponent(path)}`;
}

/** 项目文件端点的拖出 URL。 */
export function projectFileDragUrl(projectId: number, relPath: string): string {
  return `/api/projects/${projectId}/file?dl=1&path=${encodeURIComponent(relPath)}`;
}

/** 预热转真条目的字节上限：超过的拖起时等不了 fetch，只走 DownloadURL。 */
const FILE_ITEM_CAP = 16 * 1024 * 1024;

/** 预热缓存：pointerdown 起飞 fetch，dragstart 时已落地即用（没落地就跳过）。 */
const warmCache = new Map<string, { blob?: Blob; failed?: boolean }>();

export function warmFileDrag(url: string): void {
  if (warmCache.has(url)) return;
  if (warmCache.size > 32) warmCache.clear();
  const entry: { blob?: Blob; failed?: boolean } = {};
  warmCache.set(url, entry);
  void fetch(url)
    .then((r) => {
      if (!r.ok) throw new Error(String(r.status));
      return r.blob();
    })
    .then((blob) => {
      if (blob.size > FILE_ITEM_CAP) warmCache.delete(url);
      else entry.blob = blob;
    })
    .catch(() => {
      entry.failed = true;
    });
}

/** dragstart 装真 File 条目（缓存没到手 = 不装，调用方仍有 DownloadURL 兜着）。 */
export function addFileItem(dt: DataTransfer, url: string, name: string): void {
  const blob = warmCache.get(url)?.blob;
  if (!blob) return;
  try {
    dt.items.add(new File([blob], name));
  } catch {
    // 装不上不拦拖拽：DownloadURL 通道还在
  }
}

/** dragstart 装料：Chromium 装文件拖（DownloadURL [+ 已预热的真 File]）；Firefox 只装路径文本。 */
export function setFileDrag(dt: DataTransfer, name: string, url: string, absPath: string): void {
  dt.effectAllowed = 'copy';
  if (/firefox/i.test(navigator.userAgent)) {
    dt.setData('text/uri-list', url);
    dt.setData('text/plain', absPath);
    return;
  }
  addFileItem(dt, url, name);
  // DownloadURL 形如 `mime:filename:url`——文件名不编码冒号/分号即可（浏览器
  // 只认第一处冒号与首个换行前的 URL 段）。
  dt.setData('DownloadURL', `application/octet-stream:${name}:${location.origin}${url}`);
}
