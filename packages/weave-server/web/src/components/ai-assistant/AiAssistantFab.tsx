import { useEffect, useRef, useState } from 'react';
import { ArrowUpDown, Bot, MessagesSquare, Monitor, Sparkles } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { useTransferProgress } from '@/lib/transfer-progress';

export function AiAssistantFab({
  previewCount,
  aiEnabled,
  onOpenPreview,
  onOpenClip,
  onOpenWall,
  onOpenAi,
  onCollapsePanels,
}: {
  previewCount: number;
  aiEnabled: boolean;
  onOpenPreview: () => void;
  onOpenClip: () => void;
  onOpenWall: () => void;
  onOpenAi: () => void;
  onCollapsePanels: () => void;
}) {
  const t = useT();
  const progress = useTransferProgress();
  const [fabOpen, setFabOpen] = useState(false);
  // 浮球位置：右下角缺省，拖动后 localStorage 记忆（right/bottom 像素，CSS px
  // 量纲——与 fixed 定位同尺，zoom 换算不掺和）。读入越界按缺省，视口变化 clamp。
  const [fabPos, setFabPos] = useState<{ right: number; bottom: number }>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('weave:fab-pos') ?? '');
      if (
        Number.isFinite(v?.right) && v.right >= 0 && v.right <= 640 &&
        Number.isFinite(v?.bottom) && v.bottom >= 0 && v.bottom <= 640
      ) return { right: v.right, bottom: v.bottom };
    } catch { /* 缺省右下角 */ }
    return { right: 8, bottom: 8 };
  });
  const dragRef = useRef<{ startX: number; startY: number; origRight: number; origBottom: number; moved: boolean; pointerId: number } | null>(null);
  // pointerup 与其后到达的合成 click 之间 dragRef 已清空——moved 标志经它过桥
  const fabMovedClickRef = useRef(false);
  const hostRef = useRef<HTMLSpanElement>(null);

  // 点外部收起（移动端没有 hover，onMouseLeave 永不触发——菜单点开就常开，
  // 展开组会压住页面底部的按钮）：pointerdown 在浮球组外即收；收起先行，
  // 该次 pointerdown 的 click 仍照常落到页面元素上。
  useEffect(() => {
    if (!fabOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      const host = hostRef.current;
      if (host && e.target instanceof Node && host.contains(e.target)) return;
      setFabOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [fabOpen]);

  // 视口缩/转屏时把浮球 clamp 回屏内；位置记忆持久化。
  useEffect(() => {
    try {
      localStorage.setItem('weave:fab-pos', JSON.stringify(fabPos));
    } catch { /* 存不进去就只活这一局 */ }
  }, [fabPos]);
  useEffect(() => {
    const clamp = (): void => {
      setFabPos((p) => ({
        right: Math.min(p.right, Math.max(0, window.innerWidth - 48)),
        bottom: Math.min(p.bottom, Math.max(0, window.innerHeight - 48)),
      }));
    };
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, []);

  return (
    <span
      ref={hostRef}
      className="group fixed z-50 flex touch-none select-none flex-col items-center gap-1.5"
      style={{
        right: `calc(${fabPos.right}px + env(safe-area-inset-right, 0px))`,
        bottom: `calc(${fabPos.bottom}px + env(safe-area-inset-bottom, 0px))`,
      }}
      onMouseLeave={() => setFabOpen(false)}
      onPointerDown={(e) => {
        if (dragRef.current) return;
        dragRef.current = {
          startX: e.clientX, startY: e.clientY,
          origRight: fabPos.right, origBottom: fabPos.bottom, moved: false,
          pointerId: e.pointerId,
        };
      }}
      onPointerMove={(e) => {
        const d = dragRef.current;
        if (!d) return;
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (!d.moved && Math.hypot(dx, dy) < 5) return; // 阈值内算点击不算拖
        if (!d.moved) {
          // 过阈值才 capture：原地点击不劫持 hit-test，合成 click 仍落到浮球按钮
          d.moved = true;
          try { e.currentTarget.setPointerCapture(d.pointerId); } catch { /* 指针已走 */ }
        }
        // 位移→right/bottom（CSS px 量纲，clientX 即 CSS px）
        setFabPos({
          right: Math.min(Math.max(0, d.origRight - dx), Math.max(0, window.innerWidth - 48)),
          bottom: Math.min(Math.max(0, d.origBottom - dy), Math.max(0, window.innerHeight - 48)),
        });
      }}
      onPointerUp={(e) => {
        const d = dragRef.current;
        dragRef.current = null;
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }
        if (d?.moved) {
          // 拖完收起展开组：位置变了，旧方向不合适；moved 标志过桥给合成 click
          fabMovedClickRef.current = true;
          setFabOpen(false);
          e.preventDefault();
        }
      }}
    >
      {/* 展开组**真收纳**：收起时容器高度归零（子按钮不再悬在原位挡页面底部的
          按钮），展开时从浮球后面长出来——外层 overflow-hidden 裁剪 + max-height
          过渡，子按钮贴浮球一侧（列尾）先露、逐枚滑出；透明度/位移同步过渡。
          移动端无 hover：开关只靠点浮球与点外部收起（onMouseLeave 只是桌面加成）。
          贴顶时 flex-col-reverse 翻转，子按钮改从浮球下方长出（不出屏顶）。 */}
      <div
        className={`flex flex-col items-center gap-1.5 transition-[max-height,opacity] duration-300 ease-out ${
          fabOpen ? 'max-h-40 opacity-100 overflow-visible' : 'max-h-0 overflow-hidden opacity-0'
        } ${fabPos.bottom > window.innerHeight - 200 ? 'flex-col-reverse' : ''}`}
        aria-hidden={!fabOpen}
      >
        <span className="relative inline-flex">
          <Tooltip label={previewCount > 0 ? t('preview.openCount', { n: previewCount }) : t('preview.open')} side="left">
            <button
              type="button"
              aria-label={previewCount > 0 ? t('preview.openCount', { n: previewCount }) : t('preview.open')}
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                onOpenPreview();
                setFabOpen(false);
              }}
              className={`grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 transition-colors hover:bg-neutral-800 ${
                previewCount > 0 ? 'text-emerald-300' : 'text-amber-300'
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          {previewCount > 0 && (
            <span className="pointer-events-none absolute -top-1 -right-1 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
              {previewCount}
            </span>
          )}
        </span>
        <Tooltip label={t('clipTransfer.title')} side="left">
          <button
            type="button"
            tabIndex={fabOpen ? 0 : -1}
            onClick={() => {
              onOpenClip();
              setFabOpen(false);
            }}
            className="grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-emerald-300 transition-colors hover:bg-neutral-800"
          >
            <ArrowUpDown className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip label={t('share.danmakuWall')} side="left">
          <button
            type="button"
            tabIndex={fabOpen ? 0 : -1}
            onClick={() => {
              onOpenWall();
              setFabOpen(false);
            }}
            className="grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-sky-300 transition-colors hover:bg-neutral-800"
          >
            <MessagesSquare className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        {aiEnabled && (
          <Tooltip label={t('ai.title')} side="left">
            <button
              type="button"
              tabIndex={fabOpen ? 0 : -1}
              onClick={() => {
                onOpenAi();
                setFabOpen(false);
              }}
              className="grid h-7 w-7 place-items-center rounded-full border border-edge/[0.08] bg-neutral-900/90 text-violet-300 transition-colors hover:bg-neutral-800"
            >
              <Bot className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        )}
      </div>
      {/* 浮球：未聚焦收缩微旋（scale-90 -rotate-12），聚焦旋正放大（组 hover 驱动，
          子按钮也被算进聚焦区）；点击展开菜单，再点收纳；按住可拖到任意角落
          （外层 pointer 拖动，位移 <5px 判为点击落到这里）。shrink-0 = 高度过渡时
          不被压缩（展开组 max-h 归零不牵连浮球自身）。外圈进度环复用下载/接收进度。 */}
      <span className="relative inline-flex shrink-0">
        {progress && (
          <svg
            viewBox="0 0 40 40"
            className="pointer-events-none absolute -inset-1 h-10 w-10 -rotate-90"
            aria-hidden
          >
            <circle cx="20" cy="20" r="18" fill="none" strokeWidth="2" className="stroke-neutral-700" />
            <circle
              cx="20"
              cy="20"
              r="18"
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              className="stroke-sky-400 transition-[stroke-dashoffset] duration-300"
              strokeDasharray={2 * Math.PI * 18}
              strokeDashoffset={2 * Math.PI * 18 * (1 - progress.ratio)}
            />
          </svg>
        )}
        <button
          type="button"
          onClick={() => {
            if (fabMovedClickRef.current) {
              fabMovedClickRef.current = false;
              return; // 拖动收尾的合成 click 不当点击
            }
            setFabOpen((value) => !value);
            onCollapsePanels();
          }}
          className="grid h-8 w-8 shrink-0 scale-90 place-items-center -rotate-12 rounded-full border border-edge/[0.08] bg-neutral-900/90 text-neutral-300 shadow-mac-sm transition-all duration-300 ease-out group-hover:scale-100 group-hover:rotate-0 group-hover:text-neutral-100"
        >
          <Sparkles className={`h-4 w-4 transition-transform duration-300 ${fabOpen ? 'rotate-45' : ''}`} />
        </button>
      </span>
    </span>
  );
}
