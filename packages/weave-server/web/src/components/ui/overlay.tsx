import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBackPop } from '@/lib/back-pop';
import { cn } from '@/lib/utils';

type EscHandler = () => void;

/** Esc 关闭栈（纯逻辑可测）：多层弹层叠加时只归最上层。 */
export function createOverlayStack() {
  const stack: EscHandler[] = [];
  return {
    push(handler: EscHandler): () => void {
      stack.push(handler);
      return () => {
        const at = stack.indexOf(handler);
        if (at >= 0) stack.splice(at, 1);
      };
    },
    escape(): boolean {
      const top = stack[stack.length - 1];
      if (!top) return false;
      top();
      return true;
    },
  };
}

const escStack = createOverlayStack();

interface OverlayProps {
  open: boolean;
  onClose: () => void;
  zIndex?: number;
  className?: string;
  /** 固定定位容器类；缺省居中模态（inset-0 居中 + p-3 lg:p-6）。 */
  containerClassName?: string;
  /** 遮罩：缺省/true = bg-black/60；false = 无遮罩；字符串 = 自定义遮罩类。 */
  backdrop?: boolean | string;
  /** 移动端返回键与 Esc 是否关闭（缺省 true）。 */
  dismissible?: boolean;
  /** 遮罩点击是否关闭（缺省跟随 dismissible）。 */
  closeOnBackdrop?: boolean;
  /** 拦下从门户冒泡到 React 父链的合成事件（嵌在别的弹层里时用）。 */
  stopPropagation?: boolean;
  children: ReactNode;
}

/**
 * 模态弹层基元：portal 到 body（侧栏 backdrop-filter 会裁剪 fixed 后代）、
 * 半透明遮罩点击关闭、移动端返回键与 Esc 关闭；全屏 / 浮层通过容器与遮罩类表达。
 */
export function Overlay({
  open,
  onClose,
  zIndex = 50,
  className,
  containerClassName,
  backdrop = true,
  dismissible = true,
  closeOnBackdrop = dismissible,
  stopPropagation = false,
  children,
}: OverlayProps) {
  useBackPop(open && dismissible, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    if (!open || !dismissible) return;
    const pop = escStack.push(onClose);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (escStack.escape()) e.stopPropagation();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      pop();
    };
  }, [open, onClose, dismissible]);
  if (!open) return null;

  const backdropClass = backdrop === true ? 'bg-black/60' : backdrop || null;
  return createPortal(
    <div
      className={cn('fixed', containerClassName ?? 'inset-0 flex items-center justify-center p-3 lg:p-6')}
      style={{ zIndex }}
      onClick={stopPropagation ? (e) => e.stopPropagation() : undefined}
    >
      {backdropClass && (
        // 负 z-index 让遮罩排在静态面板之下（容器 fixed + z-index 自成层叠上下文）
        <div
          className={cn('absolute inset-0 -z-10', backdropClass)}
          onClick={closeOnBackdrop ? onClose : undefined}
        />
      )}
      <div className={cn('contents', className)}>{children}</div>
    </div>,
    document.body,
  );
}
