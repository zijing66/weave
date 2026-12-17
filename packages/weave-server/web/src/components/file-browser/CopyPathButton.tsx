import { Copy } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { copyText } from '@/lib/clipboard';
import { useActionFeedback } from '@/lib/action-feedback';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';

/** 复制绝对路径按钮：成功打勾 2s 还原，失败 toast（文件浏览器 / 选择器头部共用）。 */
export function CopyPathButton({
  text,
  feedbackKey,
  className,
  iconClassName,
  side = 'top',
}: {
  text: string;
  feedbackKey: string;
  className?: string;
  iconClassName?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
}) {
  const t = useT();
  const fb = useActionFeedback();
  return (
    <Tooltip label={t('tasks.fileCopyAbsPath')} side={side}>
      <button
        type="button"
        aria-label={t('tasks.fileCopyAbsPath')}
        onClick={() => {
          if (!text) return;
          void fb.run(
            feedbackKey,
            async () => {
              const ok = await copyText(text);
              if (!ok) throw new Error('copy failed');
            },
            { fail: () => t('common.copyFailed') },
          );
        }}
        className={className}
      >
        <FeedbackIcon
          state={fb.stateOf(feedbackKey)}
          className={iconClassName}
          icon={<Copy className={iconClassName} />}
        />
      </button>
    </Tooltip>
  );
}
