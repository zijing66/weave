export const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

/** markdown 复用全局渲染管线（FileViewer 同款）。 */
export const MARKDOWN_EXT = /\.(md|markdown)$/i;

/** iframe 预览型（服务端给真实 content-type + sandbox 头）。 */
export const IFRAME_EXT = /\.(html?|svg)$/i;

export type DocumentKind = 'pdf' | 'docx' | 'xlsx' | 'pptx';
export const DOCUMENT_EXT = /\.(pdf|docx|xlsx?|xlsm|xlsb|pptx)$/i;

export function documentKindOf(name: string): DocumentKind | null {
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.docx$/i.test(name)) return 'docx';
  if (/\.(xlsx?|xlsm|xlsb)$/i.test(name)) return 'xlsx';
  if (/\.pptx$/i.test(name)) return 'pptx';
  return null;
}

/** 下载型（服务端给 attachment；浏览器转交本地应用/下载管理器）。旧版 Office 不解析。 */
export const DOWNLOAD_EXT =
  /\.(doc|ppt|zip|gz|tar|rar|7z|exe|dll|bin|woff2?|ttf|otf|ico|mp4|mp3|wav|mov)$/i;

/** 预览分派：这张文件在第三栏怎么摆。 */
export type PreviewKind = 'image' | 'iframe' | 'document' | 'download' | 'text';
export const previewKindOf = (name: string): PreviewKind =>
  IMAGE_EXT.test(name)
    ? 'image'
    : IFRAME_EXT.test(name)
      ? 'iframe'
      : DOCUMENT_EXT.test(name)
        ? 'document'
        : DOWNLOAD_EXT.test(name)
          ? 'download'
          : 'text';
