import { useEffect, useRef, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/lib/use-media-query';
import { FileCode } from 'lucide-react';
import type { FileHistoryEntry } from '@/lib/file-history';

/** 「最近打开」下拉面板：头部 History 图标点开。打开那一拍对每条路径惰性
 *  校验（按其父目录子树现查），失效条目置灰标「已失效」不可点——不自动剔除，
 *  账还留着（目录改回来还能用）。 */
/** 历史下拉面板（文件浏览器与目录选择器共用；落点按锚按钮视口钳制，移动端不溢出）。 */
export function HistoryPanel({
  open,
  history,
  alive,
  onOpen,
  onClose,
}: {
  open: boolean;
  history: FileHistoryEntry[];
  alive: Set<string> | null;
  onOpen: (e: FileHistoryEntry) => void;
  onClose: () => void;
}) {
  const t = useT();
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const ref = useRef<HTMLDivElement>(null);
  /** 展开那一拍定宽与水平落点。面板是 absolute，坐标系 = 按钮的小 relative 容器
   *  而非视口——视口目标坐标要减去容器自身的偏移才是 style.left。桌面 = 与路径行
   *  同宽贴行左缘（「和标题宽度一致」）；移动端 = 横向占满屏宽（左右各 8px 边）。
   *  落点恒钳视口内，任何屏宽都不溢出。 */
  const [pos, setPos] = useState<{ left: number; width: number } | null>(null);
  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const host = ref.current?.parentElement;
    const hostRect = host?.getBoundingClientRect();
    // 锚 = 容器外层的路径行（再上一层才是与标题同宽的行）。
    const anchor =
      host?.parentElement ?? host ?? null;
    const a = anchor?.getBoundingClientRect();
    const vw = window.innerWidth;
    const toHost = (viewLeft: number): number =>
      hostRect ? viewLeft - hostRect.left : viewLeft;
    if (isDesktop && a) {
      const width = Math.max(a.width, 320);
      const viewLeft = Math.max(8, Math.min(a.left, vw - width - 8));
      setPos({ left: toHost(viewLeft), width });
    } else {
      const width = vw - 16;
      setPos({ left: toHost(8), width });
    }
  }, [open, isDesktop]);
  // 点外面收面板（Esc 归弹窗自己的退层链管，面板不抢）。
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent): void => {
      if (!(e.target as HTMLElement | null)?.closest?.('[data-history-panel]')) {
        onClose();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      ref={ref}
      data-history-panel
      className="absolute top-full z-[60] mt-1 rounded-lg border border-edge/[0.08] bg-neutral-900 shadow-mac py-1"
      style={pos ?? undefined}
    >
      <p className="px-3 pb-1 pt-1 text-10 font-medium uppercase tracking-wide text-neutral-500">
        {t('tasks.fileHistoryTitle')}
      </p>
      {history.length === 0 && (
        <p className="px-3 py-3 text-11 text-neutral-600">{t('tasks.fileHistoryEmpty')}</p>
      )}
      {history.map((e) => {
        const key = e.projectId != null ? `${e.projectId}:${e.path}` : e.path;
        const dead = alive !== null && !alive.has(key);
        return (
          <button
            key={key}
            type="button"
            disabled={dead}
            title={dead ? t('tasks.fileHistoryDead') : e.path}
            onClick={() => onOpen(e)}
            className={cn(
              'flex w-full items-center gap-2 px-3 py-1.5 text-left text-11',
              dead
                ? 'text-neutral-600'
                : 'text-neutral-300 hover:bg-edge/[0.06] hover:text-neutral-100',
            )}
          >
            <FileCode className="h-3 w-3 shrink-0 text-neutral-500" />
            <span className="min-w-0 flex-1 truncate">{e.name}</span>
            {e.projectName && (
              <span className="shrink-0 truncate text-10 text-neutral-600">{e.projectName}</span>
            )}
            <span className="shrink-0 text-10 text-neutral-600">
              {new Date(e.at).toLocaleDateString()}
            </span>
            {dead && (
              <span className="shrink-0 text-10 text-neutral-600">
                {t('tasks.fileHistoryDead')}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
