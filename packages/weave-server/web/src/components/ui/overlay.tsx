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
  children: ReactNode;
}

/**
 * 模态弹层基元：portal 到 body（侧栏 backdrop-filter 会裁剪 fixed 后代）、
 * 半透明遮罩点击关闭、移动端返回键与 Esc 关闭。
 */
export function Overlay({ open, onClose, zIndex = 50, className, children }: OverlayProps) {
  useBackPop(open, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    if (!open) return;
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
  }, [open, onClose]);
  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 flex items-center justify-center p-3 lg:p-6" style={{ zIndex }}>
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className={cn('relative', className)}>{children}</div>
    </div>,
    document.body,
  );
}
