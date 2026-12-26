import { useEffect, useRef, type ReactNode } from 'react';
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

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const focusStack: HTMLElement[] = [];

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
  /** 非模态浮层：不抢焦点、不拦 Esc/返回键、不铺遮罩（由调用方控制 pointer-events）。 */
  modal?: boolean;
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
  modal = true,
  children,
}: OverlayProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  useBackPop(open && dismissible && modal, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    if (!open || !dismissible || !modal) return;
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
  }, [open, onClose, dismissible, modal]);
  useEffect(() => {
    if (!open || !modal) return;
    const root = rootRef.current;
    if (!root) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusStack.push(root);
    const focusables = (): HTMLElement[] =>
      Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
    const raf = requestAnimationFrame(() => {
      if (root.contains(document.activeElement)) return;
      const first = focusables()[0];
      if (first) first.focus({ preventScroll: true });
      else {
        root.tabIndex = -1;
        root.focus({ preventScroll: true });
      }
    });
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab' || focusStack[focusStack.length - 1] !== root) return;
      const list = focusables();
      if (list.length === 0) {
        e.preventDefault();
        root.focus({ preventScroll: true });
        return;
      }
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !root.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !root.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey, true);
      const at = focusStack.lastIndexOf(root);
      if (at >= 0) focusStack.splice(at, 1);
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, modal]);
  if (!open) return null;

  const backdropClass = modal ? (backdrop === true ? 'bg-black/60' : backdrop || null) : null;
  return createPortal(
    <div
      ref={rootRef}
      role={modal ? 'dialog' : undefined}
      aria-modal={modal ? 'true' : undefined}
      className={cn('fixed outline-none', containerClassName ?? 'overlay-safe inset-0 flex items-center justify-center')}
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
