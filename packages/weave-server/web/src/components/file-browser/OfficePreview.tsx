import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { documentKindOf } from './preview-kind';

const SHEET_MAX_ROWS = 500;
const SHEET_MAX_COLS = 60;

function PreviewStatus({ text }: { text: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center gap-1.5 p-4 text-11 text-neutral-500">
      {text}
    </div>
  );
}

function DocxPreview({ data }: { data: ArrayBuffer }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const t = useT();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    el.innerHTML = '';
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const { renderAsync } = await import('docx-preview');
        if (cancelled || !ref.current) return;
        await renderAsync(data.slice(0), ref.current, undefined, {
          className: 'docx-preview',
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          useBase64URL: true,
        });
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (el) el.innerHTML = '';
    };
  }, [data]);
  return (
    <div className="office-docx-host relative flex min-h-0 flex-1 flex-col overflow-auto bg-neutral-800">
      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-neutral-900/50 text-11 text-neutral-400">
          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
          {t('tasks.docLoading')}
        </div>
      )}
      {error ? <PreviewStatus text={`${t('tasks.docPreviewFailed')}：${error}`} /> : <div ref={ref} className="min-w-0" />}
    </div>
  );
}

function XlsxPreview({ data }: { data: ArrayBuffer }) {
  const t = useT();
  const [bookState, setBookState] = useState<{
    mod: typeof import('xlsx');
    book: import('xlsx').WorkBook;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    void (async () => {
      try {
        const mod = await import('xlsx');
        if (cancelled) return;
        const book = mod.read(data.slice(0), { type: 'array' });
        if (!cancelled) {
          setBookState({ mod, book });
          setActive(0);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [data]);
  const sheetNames = bookState?.book.SheetNames ?? [];
  const { rows, truncated } = useMemo(() => {
    if (!bookState) return { rows: [] as string[][], truncated: false };
    const name = sheetNames[active];
    const sheet = name ? bookState.book.Sheets[name] : undefined;
    if (!sheet) return { rows: [] as string[][], truncated: false };
    const { mod } = bookState;
    const ref = sheet['!ref'];
    if (!ref) return { rows: [] as string[][], truncated: false };
    const range = mod.utils.decode_range(ref);
    const truncatedRows = range.e.r - range.s.r + 1 > SHEET_MAX_ROWS;
    const truncatedCols = range.e.c - range.s.c + 1 > SHEET_MAX_COLS;
    const raw = mod.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      raw: false,
      defval: '',
      blankrows: false,
      range: {
        s: { r: range.s.r, c: range.s.c },
        e: {
          r: Math.min(range.e.r, range.s.r + SHEET_MAX_ROWS - 1),
          c: Math.min(range.e.c, range.s.c + SHEET_MAX_COLS - 1),
        },
      },
    });
    const grid = raw.map((row) =>
      (Array.isArray(row) ? row : []).map((cell) => (cell == null ? '' : String(cell))),
    );
    return { rows: grid, truncated: truncatedRows || truncatedCols };
  }, [active, bookState, sheetNames]);
  if (error) return <PreviewStatus text={`${t('tasks.docPreviewFailed')}：${error}`} />;
  if (!bookState) {
    return (
      <PreviewStatus
        text={t('tasks.docLoading')}
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sheetNames.length > 1 && (
        <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-edge/[0.06] px-2 py-1">
          {sheetNames.map((name, i) => (
            <button
              key={`${name}-${i}`}
              type="button"
              onClick={() => setActive(i)}
              className={
                i === active
                  ? 'shrink-0 rounded bg-blue-500/15 px-2 py-0.5 text-10 text-blue-300'
                  : 'shrink-0 rounded px-2 py-0.5 text-10 text-neutral-400 hover:bg-edge/[0.06]'
              }
            >
              {name}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto p-2">
        {rows.length === 0 ? (
          <PreviewStatus text={t('tasks.docEmptySheet')} />
        ) : (
          <table className="border-collapse text-11 text-neutral-200">
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      className="max-w-[360px] whitespace-pre-wrap break-words border border-edge/[0.08] px-1.5 py-0.5 align-top"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {truncated && (
        <p className="shrink-0 border-t border-edge/[0.06] px-2 py-1 text-10 text-amber-500/80">
          {t('tasks.docSheetTruncated', { rows: SHEET_MAX_ROWS, cols: SHEET_MAX_COLS })}
        </p>
      )}
    </div>
  );
}

function PptxPreview({ data }: { data: ArrayBuffer }) {
  const t = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    let previewer: { preview(file: ArrayBuffer): Promise<unknown>; destroy?(): void } | null = null;
    el.innerHTML = '';
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const { init } = await import('pptx-preview');
        if (cancelled || !ref.current) return;
        const width = Math.max(320, Math.floor(ref.current.clientWidth || 800));
        previewer = init(ref.current, { width, height: Math.round((width * 9) / 16), mode: 'list' });
        await previewer.preview(data.slice(0));
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      try {
        previewer?.destroy?.();
      } catch {
        /* ignore */
      }
      if (el) el.innerHTML = '';
    };
  }, [data]);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-auto bg-neutral-800">
      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-neutral-900/50 text-11 text-neutral-400">
          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
          {t('tasks.docLoading')}
        </div>
      )}
      {error ? <PreviewStatus text={`${t('tasks.docPreviewFailed')}：${error}`} /> : <div ref={ref} className="min-w-0 p-2" />}
    </div>
  );
}

export function OfficePreview({ name, data }: { name: string; data: ArrayBuffer }) {
  const kind = documentKindOf(name);
  if (kind === 'docx') return <DocxPreview data={data} />;
  if (kind === 'xlsx') return <XlsxPreview data={data} />;
  if (kind === 'pptx') return <PptxPreview data={data} />;
  return <PreviewStatus text={`${kind ?? '?'}`} />;
}

/** 从 URL 取字节后交给 OfficePreview（文件浏览器项目预览端点）。 */
export function OfficePreviewUrl({ name, url }: { name: string; url: string }) {
  const t = useT();
  const query = useQuery({
    queryKey: ['office-preview-bytes', url],
    queryFn: async ({ signal }) => {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error((await res.text().catch(() => '')) || `HTTP ${res.status}`);
      return await res.arrayBuffer();
    },
    staleTime: 60_000,
    retry: false,
  });
  if (query.isPending) {
    return (
      <PreviewStatus text={t('tasks.docLoading')} />
    );
  }
  if (query.error) {
    return <PreviewStatus text={`${t('tasks.docPreviewFailed')}：${query.error instanceof Error ? query.error.message : String(query.error)}`} />;
  }
  return <OfficePreview name={name} data={query.data} />;
}
