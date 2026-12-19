import { useEffect, useState } from 'react';
import { Check, Copy, FileText, Folder, MessageSquareText, Search } from 'lucide-react';
import { copyText } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import type { PaletteRow } from './types';

/** 行尾复制钮：悬停 tooltip 展示完整内容（可选中复制），点击直写剪贴板。 */
export function CopyButton({
  text,
  tip,
  ariaLabel,
  touch,
}: {
  text: string;
  tip: string;
  ariaLabel: string;
  touch: boolean;
}) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <Tooltip label={tip} side="top" className="shrink-0">
      <button
        type="button"
        aria-label={ariaLabel}
        onClick={(e) => {
          e.stopPropagation();
          void copyText(text).then((ok) => setDone(ok));
        }}
        className={cn(
          'flex items-center rounded text-neutral-600 hover:text-neutral-300',
          touch ? 'p-2' : 'p-0.5',
        )}
      >
        {done ? (
          <Check className="h-3 w-3 text-green-500" />
        ) : (
          <Copy className="h-3 w-3" />
        )}
      </button>
    </Tooltip>
  );
}

export function GroupIcon({ groupId, path }: { groupId: PaletteRow['groupId']; path?: string }) {
  if (groupId === 'files' || groupId === 'content') {
    const isDir = groupId === 'files' && (path?.endsWith('/') ?? false);
    return isDir ? (
      <Folder className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
    ) : (
      <FileText className="h-3.5 w-3.5 text-neutral-500 shrink-0" />
    );
  }
  if (groupId === 'messages') {
    return <MessageSquareText className="h-3.5 w-3.5 text-neutral-500 shrink-0" />;
  }
  return <Search className="h-3.5 w-3.5 text-neutral-500 shrink-0" />;
}

/** 子串高亮切片（大小写不敏感；ranges 为空 = 原样）。 */
export function Highlight({ label, ranges }: { label: string; ranges: [number, number][] }) {
  if (ranges.length === 0) return <>{label}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  for (const [start, len] of ranges) {
    if (start < at || start + len > label.length) continue;
    if (start > at) out.push(label.slice(at, start));
    out.push(
      <mark key={`${start}`} className="bg-transparent text-blue-300 font-medium">
        {label.slice(start, start + len)}
      </mark>,
    );
    at = start + len;
  }
  if (at < label.length) out.push(label.slice(at));
  return <>{out}</>;
}
