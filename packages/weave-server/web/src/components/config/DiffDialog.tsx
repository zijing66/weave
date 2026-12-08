import { useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { collapseDiff, countChanges, diffLines, pairSplitRows, type SplitDiffRow } from '@/lib/text-diff';
import { DiffRows } from '@/components/ui/diff-rows';
import { useT } from '@/i18n/I18nProvider';
import { useBackPop } from '@/lib/back-pop';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';

/** 左右分栏的一行渲染（mod = 左旧右新，孤侧补空行）。 */
function SplitRows({ rows }: { rows: readonly SplitDiffRow[] }) {
  return (
    <>
      {rows.map((row, idx) => {
        if (row.kind === 'skip') {
          return (
            <div key={idx} className="px-3 py-0.5 text-neutral-600 bg-neutral-950/40">
              ⋯ {row.count}
            </div>
          );
        }
        const leftCls =
          row.kind === 'same' ? 'text-neutral-400' : row.left !== null ? 'bg-red-500/10 text-red-200' : '';
        const rightCls =
          row.kind === 'same'
            ? 'text-neutral-400'
            : row.right !== null
              ? 'bg-emerald-500/10 text-emerald-200'
              : '';
        return (
          <div key={idx} className="grid grid-cols-2 divide-x divide-edge/[0.06]">
            <div className={cn('px-3 whitespace-pre-wrap break-all', leftCls)}>{row.left ?? ''}</div>
            <div className={cn('px-3 whitespace-pre-wrap break-all', rightCls)}>{row.right ?? ''}</div>
          </div>
        );
      })}
    </>
  );
}

/**
 * 配置差异弹窗：切换快照 / 漂移确认前把两侧逐行摆出来。
 * 只读——确认动作由调用方在这层之外给按钮（这里只负责「看清楚再决定」）。
 * `split` = Beyond Compare 式左右分栏（待保存预览用）；缺省上下堆叠。
 * `sections` = 多档逐段（写前预览：主档 + sideEffects 档各一段，header 行 = 段标签）；
 * 单段形态与 before/after 完全一致，既有调用零改动。
 */
export function DiffDialog({
  open,
  title,
  beforeLabel,
  afterLabel,
  before,
  after,
  split = false,
  sections,
  footer,
  onClose,
}: {
  open: boolean;
  title: string;
  beforeLabel: string;
  afterLabel: string;
  before: string;
  after: string;
  /** 左右分栏（左=前 右=后）；缺省上下堆叠。 */
  split?: boolean;
  /** 多档逐段（给了则以它为准，before/after 不再参与渲染）。 */
  sections?: Array<{ label: string; before: string; after: string }>;
  footer: ReactNode;
  onClose: () => void;
}) {
  const t = useT();
  const items = useMemo(
    () =>
      sections
        ? sections.map((s) => ({ label: s.label, lines: diffLines(s.before, s.after), splitRows: pairSplitRows(collapseDiff(diffLines(s.before, s.after), 3)) }))
        : [{ label: null, lines: diffLines(before, after), splitRows: pairSplitRows(collapseDiff(diffLines(before, after), 3)) }],
    [sections, before, after],
  );
  const counts = useMemo(
    () => (sections ? sections.map((s) => countChanges(diffLines(s.before, s.after))) : [countChanges(diffLines(before, after))]),
    [sections, before, after],
  );
  const added = counts.reduce((sum, c) => sum + c.added, 0);
  const removed = counts.reduce((sum, c) => sum + c.removed, 0);

  // 移动端返回键/侧滑 = 关闭弹窗（确认动作仍由 footer 的按钮做，返回只是退出）
  useBackPop(open, () => {
    onClose();
    return true;
  });

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 lg:p-6">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      {/* max-h-[86%] 不用 86dvh：根 zoom 下视口单位被二次放大（见 index.css #root 注） */}
      <div className="relative w-[860px] max-w-full max-h-[86%] rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac overflow-hidden flex flex-col">
        <header className="h-11 shrink-0 flex items-center gap-2 px-4 border-b border-edge/[0.06] frosted">
          <span className="text-sm font-semibold text-neutral-200">{title}</span>
          <span className="text-11 text-neutral-500">
            <span className="text-emerald-400">+{added}</span> / <span className="text-red-400">-{removed}</span>
          </span>
          <Tooltip label={t('common.close')} className="ml-auto">
            <button
              onClick={onClose}
              className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </header>

        <div className="shrink-0 flex items-center gap-3 px-4 py-1.5 border-b border-edge/[0.06] text-11 text-neutral-500">
          <span className="text-red-400">− {beforeLabel}</span>
          <span className="text-emerald-400">+ {afterLabel}</span>
        </div>

        <div className="flex-1 min-h-0 overflow-auto font-mono text-11 leading-5">
          {items.every((item) => item.lines.length === 0) ? (
            <p className="p-4 text-neutral-500">{t('cfg.diffNoChanges')}</p>
          ) : (
            items.map((item, idx) => (
              <div key={idx}>
                {item.label != null && (
                  <div className="sticky top-0 z-10 bg-neutral-900/95 px-4 py-1 text-11 font-medium text-neutral-400 border-b border-edge/[0.06]">
                    {item.label}
                  </div>
                )}
                {item.lines.length === 0 ? (
                  <p className="px-4 py-2 text-neutral-600">{t('cfg.diffNoChanges')}</p>
                ) : split ? (
                  <SplitRows rows={item.splitRows} />
                ) : (
                  <DiffRows rows={item.lines} />
                )}
              </div>
            ))
          )}
        </div>

        <footer className="shrink-0 border-t border-edge/[0.06] px-4 py-2.5 flex items-center justify-end gap-2 frosted">
          {footer}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
