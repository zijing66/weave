import { useEffect, useState, type ReactNode } from 'react';
import { Resizer } from '@/components/Resizer';
import { Overlay } from '@/components/ui/overlay';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { X } from 'lucide-react';

/** 左栏宽（px 绝对值记忆）：项目卡是卡片不是文本流——窗口缩放时卡片栏宽度
 *  不跟变，语义同桌面应用导航栏。160–640 只是防拖没/拖飞的护栏（非旧钳制带
 *  复活，拖多少是多少）；读入带同时天然挡掉旧 ratio 遗留值。 */
const LEFT_DEFAULT_W = 224;
const LEFT_MIN_W = 160;
const LEFT_MAX_W = 640;

/**
 * 左栏布局：桌面 inline 栏 + 拖拽调宽（宽度记忆归这里）；<lg 收进滑出抽屉。
 * 两处复用同一份 children（isDesktop 互斥渲染，不会双挂载）。
 */
export function Sidebar({
  isDesktop,
  desktopVisible,
  mobileOpen,
  onCloseMobile,
  children,
}: {
  isDesktop: boolean;
  desktopVisible: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const [leftW, setLeftW] = useState<number>(() => {
    const v = Number(localStorage.getItem('weave:col-left'));
    return Number.isFinite(v) && v >= LEFT_MIN_W && v <= LEFT_MAX_W ? v : LEFT_DEFAULT_W;
  });
  useEffect(() => localStorage.setItem('weave:col-left', String(leftW)), [leftW]);

  return (
    <>
      {desktopVisible && isDesktop && (
        <>
          <aside
            style={{ width: leftW }}
            className="shrink-0 border-r border-edge/[0.06] frosted overflow-y-auto"
          >
            {children}
          </aside>
          <Resizer onResize={(d) => setLeftW((w) => Math.min(LEFT_MAX_W, Math.max(LEFT_MIN_W, w + d)))} title={t('app.resizeLeft')} />
        </>
      )}
      {/* <lg：左栏滑出抽屉——与桌面栏复用同一 JSX 常量（isDesktop 互斥，不双挂载） */}
      {!isDesktop && mobileOpen && (
        <Overlay
          open
          onClose={onCloseMobile}
          dismissible={false}
          backdrop={false}
          zIndex={40}
          containerClassName="inset-0 z-40"
          className="contents"
        >
          <button
            aria-label={t('app.mobileDrawerClose')}
            onClick={onCloseMobile}
            className="absolute inset-0 bg-black/60 drawer-fade"
          />
          <aside
            style={{
              paddingTop: 'env(safe-area-inset-top)',
              paddingBottom: 'env(safe-area-inset-bottom)',
              paddingLeft: 'env(safe-area-inset-left)',
            }}
            className="absolute top-0 bottom-0 left-0 w-[min(88vw,360px)] bg-neutral-900 border-r border-edge/[0.08] shadow-mac flex flex-col drawer-left"
          >
            <div className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
              <span className="text-sm font-semibold tracking-tight text-neutral-200">
                {t('app.mobileProjects')}
              </span>
              <Tooltip label={t('app.mobileDrawerClose')} className="ml-auto" side="top">
                <button
                  onClick={onCloseMobile}
                  className="rounded-lg p-1.5 text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800/60 transition-colors"
                >
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
            <div className="flex-1 overflow-y-auto">{children}</div>
          </aside>
        </Overlay>
      )}
    </>
  );
}
