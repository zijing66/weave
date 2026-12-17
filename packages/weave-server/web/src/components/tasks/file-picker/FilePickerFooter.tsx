import { useT } from '@/i18n/I18nProvider';

/** 底条：条数 / 截断提示 / 按键说明。 */
export function FilePickerFooter({
  query,
  capped,
  total,
  truncated,
}: {
  query: string;
  capped: boolean;
  total: number;
  truncated: boolean;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-edge/[0.06] px-3 py-1.5 text-10 text-neutral-600">
      <span>
        {query
          ? t(capped ? 'tasks.fileHitsTop' : 'tasks.fileHits', { n: total })
          : t('tasks.fileCount', { n: total })}
      </span>
      {truncated && <span className="text-amber-500/80">{t('tasks.fileTruncated')}</span>}
      {/* 按键说明逐块摆：一整串挤在一格里，深色底上等于一团灰字 */}
      <span className="ml-auto hidden items-center gap-1 lg:flex">
        {t('tasks.fileHint')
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
