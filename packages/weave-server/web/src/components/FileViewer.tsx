import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { X, FileText } from 'lucide-react';
import { api, type AssetAgent } from '@/lib/api';
import { splitFrontmatter } from '@/lib/markdown';
import { FrontmatterCard } from '@/components/FrontmatterCard';
import { AgentBadge } from '@/components/AgentBadge';
import { SkeletonLines } from '@/components/ui/skeleton';
import { markdownPre } from '@/components/ui/mermaid-block';
import { cn } from '@/lib/utils';
import { resolveDocRelative } from '@/lib/markdown-path';
import { DownloadButton } from '@/components/ui/download-button';
import { globalFileDownloadUrl, projectAssetDownloadUrl, projectDownloadUrl } from '@/lib/file-download';

/**
 * Fetches and renders a project file. Markdown files are split into
 * frontmatter (structured card) + rendered body; other files are shown as
 * plain text. Slides into the same right-side slot as the skill drawer.
 */
export function FileViewer({
  projectId,
  relPath,
  global,
  mode = 'asset',
  agent,
  onClose,
}: {
  projectId: number;
  relPath: string;
  /** Machine-level file (~/.claude, ~/.codex) — read via the global route. */
  global?: boolean;
  /** `asset` 走资产白名单读口；`source` 读项目根内任意源码文件（架构图/知识引用）。 */
  mode?: 'asset' | 'source';
  /** Runtime surface of the file — shown as an agent badge when known. */
  agent?: AssetAgent;
  onClose: () => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setContent(null);
    setError(null);
    const req =
      mode === 'source'
        ? api.projectFileText(projectId, relPath).then((f) => ({ content: f.text, size: f.text.length }))
        : global
          ? api.readGlobalFile(relPath)
          : api.readFile(projectId, relPath);
    req
      .then((f) => setContent(f.content))
      .catch((e) => setError(String(e)));
  }, [projectId, relPath, global, mode]);

  const isMarkdown = relPath.endsWith('.md') || relPath.endsWith('.markdown');
  const parsed = content != null && isMarkdown ? splitFrontmatter(content) : null;
  const mdComponents = useMemo<Components>(() => {
    if (global) return { pre: markdownPre };
    return {
      pre: markdownPre,
      img: ({ node: _node, src, alt, title, className, ...props }) => {
        const resolved =
          typeof src === 'string' ? resolveDocRelative(relPath, src, { root: 'project' }) : null;
        return (
          <img
            {...props}
            src={resolved ? api.projectFileUrl(projectId, resolved.path) : src}
            alt={alt ?? ''}
            title={title}
            className={cn('max-w-full rounded', className)}
            loading="lazy"
          />
        );
      },
      a: ({ node: _node, href, children, className, ...props }) => {
        const resolved =
          typeof href === 'string' ? resolveDocRelative(relPath, href, { root: 'project' }) : null;
        return (
          <a
            {...props}
            href={resolved ? `${api.projectFileUrl(projectId, resolved.path)}${resolved.hash}` : href}
            className={className}
            target="_blank"
            rel="noreferrer"
          >
            {children}
          </a>
        );
      },
    };
  }, [global, projectId, relPath]);

  const downloadUrl =
    mode === 'source'
      ? projectDownloadUrl(projectId, relPath)
      : global
        ? globalFileDownloadUrl(relPath)
        : projectAssetDownloadUrl(projectId, relPath);
  const fileName = relPath.split(/[\/]/).pop() || relPath;
  return (
    <div className="absolute right-0 top-0 h-full w-full lg:w-[min(720px,88%)] z-30 flex flex-col frosted-strong border-l border-edge/[0.08] shadow-mac">
      <div className="flex items-center gap-2 p-3 border-b border-edge/[0.06]">
        <FileText className="h-4 w-4 shrink-0 text-neutral-500" />
        <span className="text-xs font-mono text-neutral-300 truncate">{relPath}</span>
        {agent && <AgentBadge agent={agent} className="shrink-0" />}
        <DownloadButton url={downloadUrl} name={fileName} className="ml-auto" />
        <button onClick={onClose} className="text-neutral-500 hover:text-neutral-300">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-4">
        {error && <p className="text-red-400 text-xs">{error}</p>}
        {content == null && !error && <SkeletonLines lines={14} className="p-0" />}
        {parsed && (
          <>
            {parsed.frontmatter && <FrontmatterCard data={parsed.frontmatter} />}
            <div className="prose prose-invert prose-sm max-w-none">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                rehypePlugins={[rehypeHighlight]}
                components={mdComponents}
              >
                {parsed.body}
              </ReactMarkdown>
            </div>
          </>
        )}
        {content != null && !isMarkdown && (
          <pre className="text-xs font-mono text-neutral-300 whitespace-pre-wrap break-all bg-neutral-900 rounded-md p-3 border border-edge/[0.06]">
            {content}
          </pre>
        )}
      </div>
    </div>
  );
}
