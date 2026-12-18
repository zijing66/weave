import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';

/** 底条：条数（多选时并排勾选数）+ 确认钮 + 按键说明。确认钮常显（桌面也有）：
 *  checkbox 勾选后不依赖 Enter 键序——移动端没有键盘，「确认选择」必须是一枚
 *  看得见的钮。 */
export function ShuttleFooter({
  rightCount,
  pickedProjectsCount,
  pickedCount,
  allowMultiPick = true,
  onConfirm,
}: {
  rightCount: number;
  pickedProjectsCount: number;
  pickedCount: number;
  allowMultiPick?: boolean;
  onConfirm: () => void;
}) {
  const t = useT();
  const total = pickedProjectsCount + pickedCount;
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-edge/[0.06] px-3 py-1.5 text-10 text-neutral-600">
      <span>
        {t('tasks.sessionPickerCount', { n: rightCount })}
        {pickedProjectsCount > 0 && (
          <span className="ml-1.5 font-medium text-cyan-300">
            {t('tasks.sessionPickerPicked', { n: pickedProjectsCount })}
          </span>
        )}
        {pickedCount > 0 && (
          <span className="ml-1.5 font-medium text-violet-300">
            {t('tasks.sessionPickerPicked', { n: pickedCount })}
          </span>
        )}
      </span>
      {total > 0 && (
        <button
          type="button"
          onClick={onConfirm}
          className="ml-auto rounded bg-violet-600/90 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-violet-500"
        >
          {t('tasks.sessionPickerConfirm', { n: total })}
        </button>
      )}
      <span className={cn('ml-auto hidden items-center gap-1 lg:flex', total > 0 && 'ml-2')}>
        {t(allowMultiPick ? 'tasks.sessionPickerKeys' : 'tasks.sessionPickerKeysSingle')
          .split(' · ')
          .map((chunk) => (
            <kbd
              key={chunk}
              className="rounded border border-edge/[0.14] bg-neutral-950 px-1.5 py-0.5 font-sans text-10 font-normal text-neutral-400"
            >
              {chunk}
            </kbd>
          ))}
      </span>
    </div>
  );
}
