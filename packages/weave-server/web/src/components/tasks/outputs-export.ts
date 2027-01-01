import { api, type SessionArtifact } from '@/lib/api';
import { conversationHtml, htmlFileName } from '@/lib/conv-html';
import { markdownImageSrcs, parseMarkdown } from '@/lib/conv-markdown';
import { collectMarkdownImages } from '@/lib/conv-export-images';
import { saveBlob } from '@/lib/file-download';
import { renderMermaidSvg } from '@/lib/mermaid';
import type { Theme } from '@/lib/theme';
import { activeHtmlHead } from './conv-export';

export async function exportMarkdownArtifactHtml(opts: {
  sessionId: string;
  artifact: SessionArtifact;
  theme: Theme;
  labels: { user: string; assistant: string; plan: string };
}): Promise<void> {
  const { sessionId, artifact, theme, labels } = opts;
  const res = await fetch(api.sessionArtifactFileUrl(sessionId, artifact.artifactId, artifact.mtime));
  if (!res.ok) throw new Error(String(res.status));
  const text = await res.text();
  const head = await activeHtmlHead();
  const diagrams = new Map<string, string>();
  for (const block of parseMarkdown(text)) {
    if (block.kind !== 'code' || block.lang !== 'mermaid') continue;
    const code = block.lines.join('\n');
    if (!code.trim() || diagrams.has(code)) continue;
    try {
      diagrams.set(code, await renderMermaidSvg(code, theme));
    } catch {
      // 渲染不出就不进表：导出里还是普通代码块
    }
  }
  const images = await collectMarkdownImages({
    sessionId,
    sources: markdownImageSrcs(text),
    docPath: artifact.path,
    artifactId: artifact.artifactId,
  });
  const html = conversationHtml(
    [{ role: 'assistant', at: artifact.mtime ?? artifact.lastSeenAt, text }],
    { title: artifact.name, labels, head, diagrams, images },
  );
  saveBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), htmlFileName(artifact.name));
}
