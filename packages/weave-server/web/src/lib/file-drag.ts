/**
 * OS 级文件拖出（拖到资源管理器 / 聊天软件发送框）：dragstart 时往
 * DataTransfer 写 `DownloadURL` MIME——Chromium 在 drop 落地把该 URL 的响应
 * 落成临时文件、再以系统文件拖（CF_HDROP）转交目标，Explorer 与聊天软件
 * 都当真文件收。要求同源 GET + cookie 自动带（两个文件端点都满足）。
 * Chromium 上只装 DownloadURL 一种味：同时带 text/plain 之类文本味时，
 * 外部应用（企业微信等）会在两种味里挑文本，落进输入框就成了路径。
 * Firefox 不支持 DownloadURL（拖出静默无效），留路径文本兜底。
 */

/** 会话文件端点的拖出 URL（dl=1 = 原样整份字节 + Content-Disposition）。 */
export function sessionFileDragUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/file?dl=1&path=${encodeURIComponent(path)}`;
}

/** 项目文件端点的拖出 URL。 */
export function projectFileDragUrl(projectId: number, relPath: string): string {
  return `/api/projects/${projectId}/file?dl=1&path=${encodeURIComponent(relPath)}`;
}

/** dragstart 装料：Chromium 只装文件拖（DownloadURL）；Firefox 只装路径文本。 */
export function setFileDrag(dt: DataTransfer, name: string, url: string, absPath: string): void {
  dt.effectAllowed = 'copy';
  if (/firefox/i.test(navigator.userAgent)) {
    dt.setData('text/uri-list', url);
    dt.setData('text/plain', absPath);
    return;
  }
  // DownloadURL 形如 `mime:filename:url`——文件名不编码冒号/分号即可（浏览器
  // 只认第一处冒号与首个换行前的 URL 段）。
  dt.setData('DownloadURL', `application/octet-stream:${name}:${location.origin}${url}`);
}
