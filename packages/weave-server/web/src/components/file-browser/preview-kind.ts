export const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

/** markdown 复用全局渲染管线（FileViewer 同款）。 */
export const MARKDOWN_EXT = /\.(md|markdown)$/i;

/** iframe 预览型（服务端给真实 content-type + sandbox 头）。 */
export const IFRAME_EXT = /\.(html?|svg|pdf)$/i;

/** 下载型（服务端给 attachment；浏览器转交本地应用/下载管理器）。 */
export const DOWNLOAD_EXT =
  /\.(docx?|xlsx?|pptx?|zip|gz|tar|rar|7z|exe|dll|bin|woff2?|ttf|otf|ico|mp4|mp3|wav|mov)$/i;

/** 预览分派：这张文件在第三栏怎么摆。 */
export type PreviewKind = 'image' | 'iframe' | 'download' | 'text';
export const previewKindOf = (name: string): PreviewKind =>
  IMAGE_EXT.test(name)
    ? 'image'
    : IFRAME_EXT.test(name)
      ? 'iframe'
      : DOWNLOAD_EXT.test(name)
        ? 'download'
        : 'text';
