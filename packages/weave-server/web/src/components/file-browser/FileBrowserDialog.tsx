import { useEffect, useRef, type ReactNode } from 'react';
import { Overlay } from '@/components/ui/overlay';
import { cn } from '@/lib/utils';

/** 全尺寸文件浏览弹窗壳：遮罩、面板尺寸、全屏态与打开聚焦（文件选择器与浏览器共用）。 */
export function FileBrowserDialog({
  onClose,
  header,
  fullscreen = false,
  children,
}: {
  onClose: () => void;
  header: ReactNode;
  fullscreen?: boolean;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  return (
    <Overlay
      open
      onClose={onClose}
      zIndex={60}
      containerClassName="inset-0 flex items-center justify-center p-4 max-lg:p-0"
      className="contents"
      dismissible={false}
      closeOnBackdrop
    >
      {/* h-[70%] 不用 70dvh：根 zoom 下视口单位被二次放大（见 index.css #root 注）。
          全屏 = 面板类切 absolute inset-0（SessionMessages 先例）：z-[55] 在右栏之上、
          菜单(60)/弹窗(60-70) 之下——开菜单或看大图不会被它挡住。 */}
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={cn(
          'relative min-h-0 w-full flex-col overflow-hidden bg-neutral-900 focus:outline-none',
          fullscreen
            ? 'absolute inset-0 z-[55] flex rounded-none border-0 shadow-none'
            : 'flex h-[82%] w-[92%] max-w-[1600px] rounded-xl border border-edge/[0.08] shadow-mac max-lg:h-full max-lg:w-full max-lg:max-w-none max-lg:rounded-none',
        )}
      >
        {header}
        {children}
      </div>
    </Overlay>
  );
}
