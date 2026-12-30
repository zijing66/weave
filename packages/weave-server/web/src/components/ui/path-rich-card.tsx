import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, FileCode, FileText, Folder, Image as ImageIcon, Globe, Maximize, Minimize, Package, X } from 'lucide-react';
import { api } from '@/lib/api';
import { errorText } from '@/lib/action-feedback';
import { useToast } from '@/components/Toast';
import { copyImage } from '@/lib/clipboard';
import { sessionFileDragUrl, setFileDrag, warmFileDrag } from '@/lib/file-drag';
import { sessionDownloadUrl, sessionZipEntryDownloadUrl, startDownload } from '@/lib/file-download';
import { DownloadButton } from '@/components/ui/download-button';
import { menuPos } from '@/lib/font-scale';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { useUiMode } from '@/lib/ui-mode';
import { resolveDocRelative } from '@/lib/markdown-path';
import { documentKindOf } from '@/components/file-browser/preview-kind';
import { OfficePreview } from '@/components/file-browser/OfficePreview';

/**
 * 路径 chip（行内）：与文本同行高的「类型图标+文件名」，悬停 tooltip 显示原始
 * 路径，点击开 modal 预览（可全屏）；文件夹 chip 点击直接资源管理器打开。
 * modal 按 `/sessions/:id/file` 响应分派：图片 / html·svg·pdf sandbox iframe /
 * 文本代码块 / 目录清单 / zip 条目列表（成员点开再拉字节）。zip 解压落 tmp、
 * TTL 过期即删（关闭即删的语义由服务端 TTL 兜住）。
 */

/** 响应分派形状（mirror of 服务端 `/sessions/:id/file`）。 */
type Preview =
  | { kind: 'image' | 'iframe' | 'pdf'; url: string }
  | { kind: 'document'; name: string; data: ArrayBuffer }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'dir'; entries: { name: string; kind: 'file' | 'dir' }[] }
  | { kind: 'zip'; key: string; entries: { name: string; size: number; isDir: boolean }[] };

type Fail = { code: number; message: string };

function failText(f: Fail): string {
  if (f.code === 403) return '项目外文件未在本对话正文中出现，不内嵌读取';
  if (f.code === 404) return '路径不存在';
  if (f.code === 413) return '文件过大';
  if (f.code === 415) return '二进制/无法识别的格式';
  return f.message || '读取失败';
}

/** 文件名（尾段）与类型外观：图标 + 文字色 + 底色——同色系让同类一眼认出
 *  （文件夹黄 / Word 蓝 / PDF 红 / 图片绿 / 网页紫 / 压缩包橙 / 数据文件天蓝）。 */
function chipParts(path: string): { name: string; Icon: typeof FileCode; tint: string; bg: string } {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)) return { name, Icon: FileText, tint: 'text-blue-400', bg: 'bg-blue-500/10' };
  if (ext === 'pdf') return { name, Icon: FileText, tint: 'text-red-400', bg: 'bg-red-500/10' };
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return { name, Icon: ImageIcon, tint: 'text-emerald-400', bg: 'bg-emerald-500/10' };
  if (['html', 'htm', 'xml'].includes(ext)) return { name, Icon: Globe, tint: 'text-violet-400', bg: 'bg-violet-500/10' };
  if (['zip', 'gz', 'tar', 'rar', '7z'].includes(ext)) return { name, Icon: Package, tint: 'text-orange-400', bg: 'bg-orange-500/10' };
  if (['md', 'txt', 'log', 'json', 'yaml', 'yml', 'toml', 'csv'].includes(ext)) return { name, Icon: FileText, tint: 'text-sky-400', bg: 'bg-sky-500/10' };
  return { name, Icon: FileCode, tint: 'text-neutral-300', bg: 'bg-neutral-500/10' };
}

/** 拉预览（403 证据闸 / 404 / 413 / 415 原样带码上抛）。 */
function sessionFileUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`;
}

async function fetchPreview(sessionId: string, path: string, entry?: { key: string; name: string }): Promise<Preview> {
  const qs = entry
    ? `zip=${encodeURIComponent(entry.key)}&entry=${encodeURIComponent(entry.name)}`
    : `path=${encodeURIComponent(path)}`;
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file?${qs}`);
  if (!res.ok) throw { code: res.status, message: await res.text().catch(() => '') } as Fail;
  const mime = res.headers.get('content-type') ?? 'text/plain';
  if (mime.includes('application/json')) {
    const body = (await res.json()) as { kind?: string; key?: string; entries?: unknown[] };
    if (body.kind === 'zip') return { kind: 'zip', key: body.key ?? '', entries: (body.entries ?? []) as { name: string; size: number; isDir: boolean }[] };
    return { kind: 'dir', entries: (body.entries ?? []) as { name: string; kind: 'file' | 'dir' }[] };
  }
  const previewName = entry?.name ?? path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  const docKind = documentKindOf(previewName);
  if (docKind === 'pdf' || mime === 'application/pdf') {
    return { kind: 'pdf', url: URL.createObjectURL(await res.blob()) };
  }
  if (docKind) {
    return { kind: 'document', name: previewName, data: await res.arrayBuffer() };
  }
  if (mime.startsWith('image/') || mime.startsWith('text/html') || mime.includes('svg')) {
    return { kind: mime.startsWith('image/') ? 'image' : 'iframe', url: URL.createObjectURL(await res.blob()) };
  }
  return { kind: 'text', text: await res.text(), truncated: res.headers.get('x-weave-truncated') === '1' };
}

/** 行内 chip：与文本同行高（h-[1.25em]，随正文 text-xs），图标+文件名。
 *  可拖出（OS 级文件拖，落 Explorer/聊天发送框都收）+ 右键菜单（复制文件）。 */
export function PathChip({ sessionId, path, line }: { sessionId: string; path: string; line: number | null }) {
  const { show } = useToast();
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewFor, setPreviewFor] = useState(path);
  const [activePath, setActivePath] = useState(path);
  const [fail, setFail] = useState<Fail | null>(null);
  const [loading, setLoading] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const touch = useUiMode().input === 'touch';
  const pressRef = useRef<{ x: number; y: number; timer: number } | null>(null);
  const clearPress = (): void => {
    if (!pressRef.current) return;
    window.clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };
  useEffect(() => clearPress, []);
  const isDir = /[\\/]$/.test(path) || !/\.[A-Za-z0-9]+$/.test(path.split(/[\\/]/).pop() ?? '');
  const { name, Icon, tint, bg } = chipParts(path.replace(/[\\/]+$/, ''));
  const dragUrl = isDir ? null : sessionFileDragUrl(sessionId, path);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent): void => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const openModal = (): void => {
    setOpen(true);
    setActivePath(path);
    setFail(null);
    if ((preview && previewFor === path) || isDir) return;
    setLoading(true);
    fetchPreview(sessionId, path)
      .then((p) => {
        setPreview(p);
        setPreviewFor(path);
      })
      .catch((e: Fail) => setFail(e))
      .finally(() => setLoading(false));
  };

  const openRelative = (target: string): void => {
    setActivePath(target);
    setFail(null);
    setPreview(null);
    setLoading(true);
    fetchPreview(sessionId, target)
      .then((p) => {
        setPreview(p);
        setPreviewFor(target);
      })
      .catch((e: Fail) => setFail(e))
      .finally(() => setLoading(false));
  };

  const closeModal = (): void => {
    setOpen(false);
    if (previewFor !== path) {
      setPreview(null);
      setPreviewFor(path);
      setActivePath(path);
      setFail(null);
    }
  };

  /** 右键「复制文件」：本机访问 = daemon 直写系统剪贴板文件格式（粘贴即文件
   *  本体，任意类型）；异机回落浏览器剪贴板（只有图片能直写位图），其余如实
   *  提示拖拽。 */
  const copyFile = (): void => {
    setMenu(null);
    if (isDir) return;
    void api
      .copySessionFile(sessionId, path)
      .then((r) => {
        if ('ok' in r) return;
        const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
        if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
          show('error', '当前是远程访问，浏览器剪贴板只支持复制图片文件，其余请拖拽');
          return;
        }
        return fetch(sessionFileDragUrl(sessionId, path))
          .then((res) => {
            if (!res.ok) throw new Error(String(res.status));
            return res.blob();
          })
          .then((blob) => copyImage(() => Promise.resolve(blob)))
          .then((r2) => {
            if (r2 !== 'ok') show('error', '浏览器剪贴板复制失败，请改用拖拽');
          });
      })
      .catch(() => show('error', '复制失败'));
  };

  // 文件夹 chip：直接资源管理器（无 modal）
  if (isDir) {
    return (
      <Tooltip label={path} className="max-w-full align-middle">
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void api.openSessionPath(sessionId, path).catch((err: unknown) => show('error', errorText(err)));
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void api.openSessionPath(sessionId, path).catch((err: unknown) => show('error', errorText(err)));
          }}
          className="mx-0.5 inline-flex h-[1.4em] max-w-full items-center gap-0.5 rounded border border-amber-500/25 bg-amber-500/10 px-1 align-middle text-[1em] leading-none text-amber-300 hover:border-amber-500/40 hover:brightness-125"
        >
          <Folder className="h-[1em] w-[1em] shrink-0 text-amber-400" />
          <span className="truncate">{name}</span>
        </button>
      </Tooltip>
    );
  }

  return (
    <>
      <Tooltip label={path} className="max-w-full align-middle">
        <button
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            openModal();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setMenu({ x: e.clientX, y: e.clientY });
          }}
          onPointerDown={(e) => {
            if (dragUrl) warmFileDrag(dragUrl);
            if (!touch || e.button !== 0) return;
            const { clientX: x, clientY: y } = e;
            clearPress();
            pressRef.current = {
              x,
              y,
              timer: window.setTimeout(() => {
                pressRef.current = null;
                setMenu({ x, y });
              }, 500),
            };
          }}
          onPointerMove={(e) => {
            const p = pressRef.current;
            if (!p) return;
            if (Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8) clearPress();
          }}
          onPointerUp={clearPress}
          onPointerCancel={clearPress}
          onDragStart={(e) => {
            if (!dragUrl) return;
            setFileDrag(e.dataTransfer, name, dragUrl, path);
          }}
          draggable
          className={`mx-0.5 inline-flex h-[1.4em] max-w-full cursor-grab items-center gap-0.5 rounded border border-edge/[0.15] ${bg} px-1 align-middle text-[1em] leading-none ${tint} hover:border-edge/[0.3] hover:brightness-125 active:cursor-grabbing`}
        >
          <Icon className="h-[1em] w-[1em] shrink-0" />
          <span className="truncate">
            {name}
            {line != null ? `:${line}` : ''}
          </span>
        </button>
      </Tooltip>
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', ...menuPos(menu.x, menu.y, 176, 96) }}
            className="z-[70] w-44 rounded-lg border border-edge/[0.08] bg-neutral-900 py-1 shadow-mac"
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              onClick={copyFile}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
            >
              <Copy className="h-3 w-3 text-neutral-500" />
              复制文件
            </button>
            <button
              type="button"
              onClick={() => {
                setMenu(null);
                if (dragUrl) startDownload({ url: sessionDownloadUrl(sessionId, path), name });
              }}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100"
            >
              <X className="h-3 w-3 rotate-45 text-neutral-500" />
              下载文件
            </button>
          </div>,
          document.body,
        )}
      {open && (
        <PathPreviewModal
          sessionId={sessionId}
          path={activePath}
          line={line}
          preview={preview}
          fail={fail}
          loading={loading}
          full={full}
          onToggleFull={() => setFull((v) => !v)}
          onClose={closeModal}
          onOpenRelative={openRelative}
          onOpenEntry={(key, entryName) =>
            fetchPreview(sessionId, path, { key, name: entryName })
              .then((p) => {
                setPreview(p);
              })
              .catch((e: Fail) => setFail(e))
          }
        />
      )}
    </>
  );
}

/** 预览 modal：点遮罩/Esc 收；右上「全屏」切换铺满视口。 */
function PathPreviewModal({
  sessionId,
  path,
  line,
  preview,
  fail,
  loading,
  full,
  onToggleFull,
  onClose,
  onOpenEntry,
  onOpenRelative,
}: {
  sessionId: string;
  path: string;
  line: number | null;
  preview: Preview | null;
  fail: Fail | null;
  loading: boolean;
  full: boolean;
  onToggleFull: () => void;
  onClose: () => void;
  onOpenEntry: (key: string, name: string) => void;
  onOpenRelative: (path: string) => void;
}) {
  const { show } = useToast();
  const mdResolve = useMemo(
    () => ({
      image: (src: string): string => {
        const resolved = resolveDocRelative(path, src, { root: 'absolute' });
        return resolved ? sessionFileUrl(sessionId, resolved.path) : src;
      },
      link: (href: string): { href: string; open?: () => void } | null => {
        const resolved = resolveDocRelative(path, href, { root: 'absolute' });
        if (!resolved) return null;
        return {
          href: `${sessionFileUrl(sessionId, resolved.path)}${resolved.hash}`,
          open: () => onOpenRelative(resolved.path),
        };
      },
    }),
    [onOpenRelative, path, sessionId],
  );
  return (
    <Overlay
      open
      onClose={onClose}
      zIndex={full ? 80 : 75}
      containerClassName={full ? 'inset-0 z-[80] flex items-center justify-center p-0' : 'inset-0 z-[75] flex items-center justify-center p-6'}
      backdrop="bg-black/70"
      className={full ? 'flex h-full w-full' : 'contents'}
    >
      <div
        className={
          full
            ? 'flex h-full w-full flex-col overflow-hidden bg-neutral-900'
            : 'flex max-h-[85vh] w-[min(880px,94vw)] flex-col overflow-hidden rounded-lg border border-edge/[0.12] bg-neutral-900'
        }
      >
        {/* 标题条：原始路径（tooltip 之外的长文落点）+ 全屏 + 关 */}
        <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.08] px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-11 text-neutral-400">{path}</span>
          {preview?.kind !== 'dir' && (
            <DownloadButton url={sessionDownloadUrl(sessionId, path)} name={path.split(/[\/]/).pop() || path} />
          )}
          <Tooltip label="全屏切换">
            <button
              type="button"
              onClick={onToggleFull}
              className="rounded p-1 text-neutral-500 hover:text-neutral-200"
            >
              {full ? <Minimize className="h-3.5 w-3.5" /> : <Maximize className="h-3.5 w-3.5" />}
            </button>
          </Tooltip>
          <Tooltip label="在资源管理器中显示">
            <button
              type="button"
              onClick={() => void api.openSessionPath(sessionId, path).catch((err: unknown) => show('error', errorText(err)))}
              className="rounded p-1 text-neutral-500 hover:text-neutral-200"
            >
              <Folder className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip label="关闭">
            <button type="button" onClick={onClose} className="rounded p-1 text-neutral-500 hover:text-neutral-200">
              <X className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>
        <div className="min-h-0 flex-1 overflow-auto p-3">
          {loading && <p className="text-11 text-neutral-500">读取中…</p>}
          {fail && (
            <p className="text-11 text-amber-400">
              ⚠ {failText(fail)}
              <button
                type="button"
                onClick={() => void api.openSessionPath(sessionId, path).catch((err: unknown) => show('error', errorText(err)))}
                className="ml-2 underline"
              >
                在资源管理器中定位
              </button>
            </p>
          )}
          {preview?.kind === 'image' && (
            <img src={preview.url} alt={path} className="mx-auto max-h-full max-w-full object-contain" />
          )}
          {preview?.kind === 'iframe' && <iframe src={preview.url} title={path} sandbox="" className="h-full min-h-[60vh] w-full rounded border border-edge/[0.08]" />}
          {preview?.kind === 'pdf' && (
            <iframe
              key={preview.url}
              src={preview.url}
              title={path}
              className="h-full min-h-[60vh] w-full rounded border border-edge/[0.08] bg-white"
            />
          )}
          {preview?.kind === 'document' && (
            <div className="flex h-full min-h-[60vh] flex-col overflow-hidden rounded border border-edge/[0.08]">
              <OfficePreview name={preview.name} data={preview.data} />
            </div>
          )}
          {preview?.kind === 'text' &&
            (/\.(md|markdown|mdx)$/i.test(path) ? (
              // markdown 用当前这套渲染器渲染（不再是原始文本）
              <div className="max-w-none">
                <AssistantMarkdown text={preview.text} resolve={mdResolve} />
                {preview.truncated && <p className="mt-1 text-10 text-neutral-500">已截断</p>}
              </div>
            ) : (
              <div className="text-11 leading-relaxed text-neutral-300">
                {preview.text.split('\n').map((l, i) => (
                  <div key={i} className={line != null && i + 1 <= line && i + 1 > line - 5 ? 'bg-sky-500/10' : undefined}>
                    <span className="mr-2 inline-block w-8 select-none text-right text-neutral-600 tabular-nums">{i + 1}</span>
                    <span className="whitespace-pre">{l}</span>
                  </div>
                ))}
                {preview.truncated && <p className="mt-1 text-10 text-neutral-500">已截断</p>}
              </div>
            ))}
          {preview?.kind === 'dir' && (
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-11 text-neutral-300">
              {preview.entries.length === 0 && <span className="text-neutral-500">空目录</span>}
              {preview.entries.map((e) => (
                <span key={e.name} className="inline-flex max-w-full items-center gap-1">
                  {e.kind === 'dir' ? <Folder className="h-3 w-3 shrink-0 text-sky-400" /> : <FileText className="h-3 w-3 shrink-0 text-neutral-500" />}
                  <span className="truncate">{e.name}</span>
                </span>
              ))}
            </div>
          )}
          {preview?.kind === 'zip' && (
            <div className="flex flex-col gap-px text-11 text-neutral-300">
              {preview.entries.map((e) => (
                <div key={e.name} className="flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-neutral-800">
                  <button
                    type="button"
                    disabled={e.isDir}
                    onClick={() => onOpenEntry(preview.key, e.name)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left disabled:opacity-70"
                  >
                    {e.isDir ? <Folder className="h-3 w-3 shrink-0 text-sky-400" /> : <FileText className="h-3 w-3 shrink-0 text-neutral-500" />}
                    <span className="min-w-0 flex-1 truncate">{e.name}</span>
                  </button>
                  {!e.isDir && (
                    <>
                      <span className="shrink-0 text-10 text-neutral-600">{fmtSize(e.size)}</span>
                      <DownloadButton
                        url={sessionZipEntryDownloadUrl(sessionId, preview.key, e.name)}
                        name={e.name.split('/').pop() ?? e.name}
                      />
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Overlay>
  );
}

function fmtSize(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`;
}
