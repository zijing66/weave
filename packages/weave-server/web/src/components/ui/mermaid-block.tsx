import {
  isValidElement,
  useEffect,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import { useT } from '@/i18n/I18nProvider';
import { useTheme } from '@/lib/theme';
import { Tooltip } from '@/components/ui/tooltip';
import { BLOCK_FRAME, BLOCK_HEADER, BLOCK_HEADER_BUTTON, BLOCK_HEADER_TITLE } from '@/components/ui/block-header';
import { cn } from '@/lib/utils';
import {
  mermaidFileName,
  mermaidPngFile,
  mermaidSvgFile,
  renderMermaidSvg,
} from '@/lib/mermaid';
import { saveBlob } from '@/lib/file-download';

/**
 * ```mermaid 围栏的图渲染（加载器与消毒口径都在 `lib/mermaid`，导出图片共用同一份）。
 * 渲染失败就把源码照原样摆着（错误原因附在标题上），绝不装作图在那儿。
 */
export function MermaidBlock({ code }: { code: string }) {
  const t = useT();
  const theme = useTheme();
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState(false);
  /** 下载在途（PNG 要画布编码）：防连点，也防下载中点 source 切换。 */
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    setSvg(null);
    setError(null);
    renderMermaidSvg(code, theme)
      .then((out) => {
        if (alive) setSvg(out);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, [code, theme]);

  /** 下载：SVG 原样、PNG 走画布 2×；编码失败沿用块内的错误位（不弹窗）。 */
  const download = (ext: 'svg' | 'png'): void => {
    if (!svg || saving) return;
    setSaving(true);
    const job =
      ext === 'svg'
        ? Promise.resolve(mermaidSvgFile(svg, theme))
        : mermaidPngFile(svg, theme);
    void job
      .then((blob) => saveBlob(blob, mermaidFileName(ext)))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setSaving(false));
  };

  return (
    <div className={cn('my-1.5 min-w-0 max-w-full overflow-hidden', BLOCK_FRAME)}>
      <div className={cn('flex items-center gap-2 px-2 py-1', BLOCK_HEADER)}>
        <span className={cn('text-10 font-medium', BLOCK_HEADER_TITLE)}>mermaid</span>
        {error && (
          <Tooltip label={error} className="min-w-0">
            <span className="block truncate text-10 text-red-400">
              {t('common.mermaidFailed')}
            </span>
          </Tooltip>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {(['svg', 'png'] as const).map((ext) => (
            <Tooltip key={ext} label={ext === 'svg' ? t('common.mermaidDownloadSvg') : t('common.mermaidDownloadPng')}>
              <button
                type="button"
                disabled={!svg || saving}
                onClick={() => download(ext)}
                className={cn(BLOCK_HEADER_BUTTON, 'px-1.5 py-px text-10 uppercase disabled:opacity-40')}
              >
                {ext}
              </button>
            </Tooltip>
          ))}
          <button
            type="button"
            onClick={() => setSource((v) => !v)}
            className={cn(BLOCK_HEADER_BUTTON, 'px-1.5 py-px text-10')}
          >
            {source ? t('common.mermaidShowChart') : t('common.mermaidShowSource')}
          </button>
        </div>
      </div>
      {source || (error && !svg) ? (
        <pre className="m-0 max-w-full overflow-x-auto p-2 text-11 text-neutral-300">{code}</pre>
      ) : svg ? (
        <div
          className="min-w-0 max-w-full overflow-x-auto p-2 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
          // mermaid 在 strict 档下已过滤过 HTML/脚本
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="p-2 text-11 text-neutral-600">{t('common.mermaidRendering')}</div>
      )}
    </div>
  );
}

/** react-markdown 的 `pre` 覆盖：语言标记为 mermaid 的围栏交给 {@link MermaidBlock}，
 *  其余原样（样式仍由外层 `[&_pre]` 类吃）。两处 markdown 面（对话气泡 / 文件预览）
 *  共用这一份，避免各写一遍围栏解析。 */
export function markdownPre({
  node: _node,
  children,
  ...props
}: ComponentPropsWithoutRef<'pre'> & { node?: unknown }) {
  const { lang, text } = fenceOf(children);
  if (lang === 'mermaid') return <MermaidBlock code={text} />;
  return <pre {...props}>{children}</pre>;
}

/** `pre` 的唯一子节点（`code`）的语言与正文。 */
function fenceOf(children: ReactNode): { lang: string | null; text: string } {
  const first = Array.isArray(children) ? children[0] : children;
  if (!isValidElement(first)) return { lang: null, text: '' };
  const props = first.props as { className?: unknown; children?: ReactNode };
  const className = typeof props.className === 'string' ? props.className : '';
  return { lang: /language-([\w-]+)/.exec(className)?.[1] ?? null, text: plainText(props.children) };
}

function plainText(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(plainText).join('');
  if (isValidElement(node)) return plainText((node.props as { children?: ReactNode }).children);
  return '';
}
