import type { FocusEvent, RefObject } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';

/** 选择器搜索框：放大镜 + 输入 + 有词才出的清除键。 */
export function PickerSearchInput({
  value,
  onChange,
  placeholder,
  inputRef,
  className,
  inputClassName,
  autoFocus,
  onBlur,
  clearLabel,
  onClear,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  className?: string;
  inputClassName?: string;
  autoFocus?: boolean;
  onBlur?: (e: FocusEvent<HTMLInputElement>) => void;
  clearLabel: string;
  onClear?: () => void;
}) {
  return (
    <div className={cn('relative', className)}>
      <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-neutral-600" />
      <Input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onBlur={onBlur}
        className={cn(
          'w-full rounded border border-edge/[0.1] bg-neutral-950 py-1 pl-7 pr-6 text-11 text-neutral-100 focus:border-edge/[0.1] focus:outline-none',
          inputClassName,
        )}
      />
      {value && (
        <button
          type="button"
          aria-label={clearLabel}
          onClick={() => {
            onChange('');
            onClear?.();
          }}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-neutral-600 hover:text-neutral-300"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  );
}
