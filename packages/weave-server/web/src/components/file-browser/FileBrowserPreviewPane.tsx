import { useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { ProjectFileEntry, ProjectRow } from '@/lib/api';
import { api } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { splitFrontmatter } from '@/lib/markdown';
import { FrontmatterCard } from '@/components/FrontmatterCard';
import { markdownPre } from '@/components/ui/mermaid-block';
import { Tooltip } from '@/components/ui/tooltip';
import { AlignLeft, Eye, FileCode, WrapText } from 'lucide-react';
import { joinAbsPath, sizeText } from './entry-display';
import { documentKindOf, MARKDOWN_EXT, previewKindOf } from './preview-kind';
import { OfficePreviewUrl } from './OfficePreview';
import { resolveDocRelative } from '@/lib/markdown-path';
import { FilePreviewChildren, FilePreviewImage, FilePreviewText } from './FilePreviewParts';
import { PreviewFindBar, PreviewFindButtons } from './PreviewFindBar';
import type { DirPreview, FilePreview } from './types';
import type { PreviewFindController } from './usePreviewFind';
import { DownloadButton } from '@/components/ui/download-button';
import { projectDownloadUrl } from '@/lib/file-download';

/** markdown 预览：FileViewer 同款管线（frontmatter 卡 + remark-gfm + 代码高亮）。
 *  相对图片/链接按当前文档所在目录解析到项目文件端点，图片可内嵌、链接就地切预览。 */
function MarkdownPreview({
  text,
  projectId,
  filePath,
  onOpenRelative,
}: {
  text: string;
  projectId: number;
  filePath: string;
  onOpenRelative?: (path: string) => void;
}) {
  const parsed = splitFrontmatter(text);
  const components = useMemo<Components>(
    () => ({
      pre: markdownPre,
      img: ({ node: _node, src, alt, title, className, ...props }) => {
        const resolved =
          typeof src === 'string' ? resolveDocRelative(filePath, src, { root: 'project' }) : null;
        const finalSrc = resolved ? api.projectFileUrl(projectId, resolved.path) : src;
        return (
          <img
            {...props}
            src={finalSrc}
            alt={alt ?? ''}
            title={title}
            className={cn('max-w-full rounded', className)}
            loading="lazy"
          />
        );
      },
      a: ({ node: _node, href, children, className, ...props }) => {
        if (typeof href === 'string') {
          const resolved = resolveDocRelative(filePath, href, { root: 'project' });
          if (resolved) {
            const url = `${api.projectFileUrl(projectId, resolved.path)}${resolved.hash}`;
            return (
              <a
                {...props}
                href={url}
                className={className}
                onClick={(e) => {
                  if (!onOpenRelative || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  onOpenRelative(resolved.path);
                }}
              >
                {children}
              </a>
            );
          }
        }
        return (
          <a {...props} href={href} className={className} target="_blank" rel="noreferrer">
            {children}
          </a>
        );
      },
    }),
    [filePath, onOpenRelative, projectId],
  );
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-4">
      {parsed.frontmatter && <FrontmatterCard data={parsed.frontmatter} />}
      <div className="prose prose-invert prose-sm max-w-none [&_pre]:whitespace-pre-wrap [&_pre]:overflow-x-hidden [&_a]:break-all [&_code]:break-words [&_code]:whitespace-pre-wrap [&_table]:block [&_table]:overflow-x-auto">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
          components={components}
        >
          {parsed.body}
        </ReactMarkdown>
      </div>
    </div>
  );
}

/** 文件元信息清单（大小 / 修改时间）：到底态右栏与三栏「选中文件」右栏共用。 */
export function FileMetaPane({ entry }: { entry: ProjectFileEntry | null }) {
  if (!entry) return <div className="min-h-0 flex-1" />;
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto py-1">
      {[
        entry.size != null ? sizeText(entry.size) : null,
        entry.mtime ? new Date(entry.mtime).toLocaleString() : null,
      ]
        .filter(Boolean)
        .map((line) => (
          <li key={line} className="px-2.5 py-1 text-10 text-neutral-500">
            {line}
          </li>
        ))}
    </ul>
  );
}

interface FileBrowserPreviewPaneProps {
  activeProjectId: number;
  picked: ProjectRow | null;
  focused: ProjectRow | null;
  root: string;
  entries: ProjectFileEntry[];
  loading: boolean;
  settled: ProjectFileEntry | null;
  preview: FilePreview | null;
  sub: DirPreview | null;
  find: PreviewFindController;
  onOpenRelative?: (path: string) => void;
}

export function FileBrowserPreviewPane({
  activeProjectId,
  picked,
  focused,
  root,
  entries,
  loading,
  settled,
  preview,
  sub,
  find,
  onOpenRelative,
}: FileBrowserPreviewPaneProps) {
  const t = useT();
  const { rawView, setRawView, wrapText, setWrapText, setBar, viewRef } = find;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge/[0.06] px-2 py-1">
        {/* 文件路径行：超长不截断，给横向滚动（细滚条）——用户要完整看着路径走。
            首屏右栏摆的是聚焦项目根子目录，这里跟着显示项目根（不跟随中栏选中下探）。 */}
        <span
          className="scrollbar-thin min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-11 text-neutral-300"
          title={!picked && focused ? focused.path : settled ? joinAbsPath(root, settled.path) : root || undefined}
        >
          {!picked && focused ? focused.path : settled ? joinAbsPath(root, settled.path, false) : ''}
        </span>
        {settled?.kind === 'file' && (
          <DownloadButton url={projectDownloadUrl(activeProjectId, settled.path)} name={settled.name} />
        )}
        {settled?.kind === 'file' && previewKindOf(settled.name) === 'text' && preview?.text != null && (
          <>
            {/* markdown 专有：渲染 ⇄ 原始切换（渲染态 CodeMirror 不在，查找无落点） */}
            {MARKDOWN_EXT.test(settled.name) && (
              <Tooltip label={rawView ? t('tasks.fileRenderedView') : t('tasks.fileRawView')}>
                <button
                  type="button"
                  aria-label={rawView ? t('tasks.fileRenderedView') : t('tasks.fileRawView')}
                  onClick={() => {
                    setRawView((v) => !v);
                    setBar(null);
                  }}
                  className={cn(
                    'rounded p-0.5 hover:text-neutral-100',
                    rawView ? 'text-blue-300' : 'text-neutral-400',
                  )}
                >
                  {rawView ? <Eye className="h-3.5 w-3.5" /> : <FileCode className="h-3.5 w-3.5" />}
                </button>
              </Tooltip>
            )}
            {/* 查找/跳行只在原始视图可用：渲染态点了等于无处高亮，不如不摆 */}
            {(!MARKDOWN_EXT.test(settled.name) || rawView) && (
              <>
                <Tooltip label={t('tasks.fileWrapToggle')}>
                  <button
                    type="button"
                    aria-label={t('tasks.fileWrapToggle')}
                    onClick={() => setWrapText((v) => !v)}
                    className={cn(
                      'rounded p-0.5 hover:text-neutral-100',
                      wrapText ? 'text-blue-300' : 'text-neutral-400',
                    )}
                  >
                    {wrapText ? <WrapText className="h-3.5 w-3.5" /> : <AlignLeft className="h-3.5 w-3.5" />}
                  </button>
                </Tooltip>
                <PreviewFindButtons controller={find} />
              </>
            )}
          </>
        )}
      </div>
      {/* 查找 / 跳到行：自己这一条，不留 CodeMirror 那个带替换的面板。
          预览是只读的，ESC 先收它。 */}
      <PreviewFindBar controller={find} />
      {!picked && focused ? (
        // 首屏两栏右栏：恒摆聚焦项目的根子目录清单（不下探选中项——核心可操作
        // 区域只有中栏即项目列表，右栏是「这个项目里有什么」的一览）。位置在
        // 目录/文件分支之前：首屏 entries[selected] 也有值，不许被下探渲染抢走。
        <FilePreviewChildren
          entries={entries}
          loading={loading && entries.length === 0}
          showSize={false}
          tintIgnored
          emptyText={t('common.empty')}
        />
      ) : settled?.kind === 'dir' ? (
        // 第三栏选中目录时列它的直接子项：**只读**，进入仍归第二栏（双击 / →），
        // 两栏都能下钻会打架。列不下就明说还有多少（不假装列全了）。
        <FilePreviewChildren
          entries={sub?.dir === settled.path ? sub.entries : []}
          loading={sub?.dir !== settled.path}
          tintIgnored
        />
      ) : settled && previewKindOf(settled.name) === 'image' ? (
        <FilePreviewImage projectId={activeProjectId} entry={settled} />
      ) : settled && previewKindOf(settled.name) === 'iframe' ? (
        // html/svg：服务端给真实 content-type + 纯 sandbox 响应头（JS 不执行、
        // opaque origin），iframe 只管渲染——sandbox 由响应头负责，元素上不重复
        // 叠（双层 sandbox 会让 contentDocument 都读不到）。key 换文件强制重载。
        <iframe
          key={settled.path}
          src={api.projectFileUrl(activeProjectId, settled.path)}
          title={settled.name}
          className="min-h-0 flex-1 border-0 bg-white"
        />
      ) : settled && previewKindOf(settled.name) === 'document' ? (
        // PDF 交给浏览器原生 viewer（响应不带 CSP sandbox，否则 viewer 不加载）；
        // docx/xlsx/pptx 在前端动态加载解析库渲染。
        documentKindOf(settled.name) === 'pdf' ? (
          <iframe
            key={settled.path}
            src={api.projectFileUrl(activeProjectId, settled.path)}
            title={settled.name}
            className="min-h-0 flex-1 border-0 bg-white"
          />
        ) : (
          <OfficePreviewUrl
            key={settled.path}
            name={settled.name}
            url={api.projectFileUrl(activeProjectId, settled.path)}
          />
        )
      ) : settled && previewKindOf(settled.name) === 'download' ? (
        // docx 这类浏览器渲不了的：给一枚下载按钮，转交本地应用打开。
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-3">
          <p className="text-11 text-neutral-500">{t('tasks.fileDownloadHint')}</p>
          <DownloadButton
            url={projectDownloadUrl(activeProjectId, settled.path)}
            name={settled.name}
            variant="label"
          />
        </div>
      ) : settled?.kind === 'file' ? (
        settled && MARKDOWN_EXT.test(settled.name) && !rawView && preview?.path === settled.path && preview.text != null ? (
          // markdown 复用全局渲染管线（FileViewer 同款：frontmatter 卡 + prose）。
          // 原始视图（rawView）才走 CodeMirror——查找/跳行只在那里有落点。
          <MarkdownPreview
            text={preview.text}
            projectId={activeProjectId}
            filePath={settled.path}
            onOpenRelative={onOpenRelative}
          />
        ) : (
          <FilePreviewText entry={settled} preview={preview} wrap={wrapText} viewRef={viewRef} />
        )
      ) : (
        <div className="min-h-0 flex-1" />
      )}
      {/* 底条：截断提示（只有文本编辑器预览有截断概念） */}
      {settled?.kind === 'file' && previewKindOf(settled.name) === 'text' && (
        <div className="flex shrink-0 items-center gap-2 border-t border-edge/[0.06] px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-10 text-neutral-500">
            {preview?.truncated && <span className="text-amber-500/80">{t('tasks.fileTruncatedNote')}</span>}
          </span>
        </div>
      )}
    </div>
  );
}
