import type { ReactNode } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/** Row quick-action icon button — tooltip 与 aria-label 同词，点击不触发行选中。 */
export function QuickButton({
  tooltip,
  pressed,
  onClick,
  danger,
  disabled,
  children,
}: {
  tooltip: string | ReactNode;
  pressed?: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** 破坏性动作（关终端）：常显红色，不是 hover 才红。 */
  danger?: boolean;
  /** 在途（切可见性等慢动作）：禁点 + 转圈由调用方给图标。 */
  disabled?: boolean;
  children: ReactNode;
}) {
  const label = typeof tooltip === 'string' ? tooltip : '';
  return (
    <Tooltip label={tooltip}>
      <button
        type="button"
        aria-label={label || 'action'}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onClick(e);
        }}
        className={cn(
          'pointer-events-auto [&_svg]:pointer-events-none inline-flex h-5 w-5 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08]',
          danger
            ? 'text-red-400 hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-300'
            : 'text-neutral-400 hover:text-neutral-100',
          disabled && 'cursor-not-allowed opacity-60',
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}
