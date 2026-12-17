import type { ReactNode } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { useCanvasTintClass } from '@/components/CanvasBackground';

/** 画布容器：非全屏固定高度、全屏贴满视口；右上角放大钮按侧面板让位。 */
export function OrchCanvasStage({
  canvasFull,
  onToggleFullscreen,
  sidePanel,
  children,
}: {
  canvasFull: boolean;
  onToggleFullscreen: () => void;
  sidePanel: 'inspector' | 'overview' | null;
  children: ReactNode;
}) {
  const t = useT();
  const tintClass = useCanvasTintClass();
  return (
    <div
      className={cn(
        // 高度在非全屏时必须显式给（子元素全绝对定位，塌 0 = 整块画布消失）
        'relative h-[420px] rounded-lg border border-edge/[0.06]',
        tintClass,
        // 全屏铺不透明底：网格照常画，但身后页面内容不许透出来（对话弹窗同款 bg）
        canvasFull && 'fixed inset-0 z-[80] h-auto rounded-none border-0 bg-neutral-900',
      )}
    >
      <Tooltip label={t(canvasFull ? 'orch.canvasExitFull' : 'orch.canvasFull')} side="top">
        <button
          type="button"
          onClick={onToggleFullscreen}
          aria-label={t(canvasFull ? 'orch.canvasExitFull' : 'orch.canvasFull')}
          className={cn(
            'absolute top-2 z-30 rounded border border-edge/[0.1] bg-neutral-900/90 p-1 text-neutral-400 transition-colors hover:text-neutral-100',
            // 右上角有面板就让位：检查器（w-80）> 总览的连线信息/首节点面板（w-64/w-60）。
            sidePanel === 'inspector'
              ? 'right-[21rem]'
              : sidePanel === 'overview'
                ? 'right-[17.5rem]'
                : 'right-2',
          )}
        >
          {canvasFull ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
        </button>
      </Tooltip>
      {children}
    </div>
  );
}
