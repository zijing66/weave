import { useT } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { CircleCheck, CircleDashed, RefreshCw } from 'lucide-react';

/** 活检测结果两行（连通 / 认证——各一行，标题下方）：running = 转圈占位，
 * idle = 未检测（不自动跑，摆「未检测」占位 + 手动检测钮——探针要真发网络请求，
 * 展开即跑拖慢打开速度；结果+检测时刻缓存在浏览器本地，下一次打开直接显示）。 */
export function AuthCheckRows({
  state,
  checkedAt,
  onRerun,
}: {
  state: 'idle' | 'running' | { reachable: boolean; authenticated: boolean };
  /** 上次真跑完成时刻（epoch ms；缓存命中时随结果一起回显）。 */
  checkedAt: number | null;
  onRerun: () => void;
}) {
  const t = useT();
  const row = (ok: boolean | null, label: string): React.ReactNode => (
    <div className="flex items-center gap-1.5">
      {ok === null ? (
        <RefreshCw className="size-3 shrink-0 animate-spin text-neutral-500" />
      ) : ok ? (
        <CircleCheck className="size-3 shrink-0 text-emerald-400" />
      ) : (
        <CircleDashed className="size-3 shrink-0 text-neutral-600" />
      )}
      <span className={cn('text-11', ok === true ? 'text-emerald-400' : ok === false ? 'text-neutral-500' : 'text-neutral-400')}>
        {label}
      </span>
    </div>
  );
  const at = checkedAt ? formatStamp(new Date(checkedAt).toISOString()) : null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {state === 'running'
        ? row(null, t('cfg.setup.checkRunning'))
        : state === 'idle'
          ? row(false, t('cfg.setup.checkNotRun'))
          : (
            <>
              {row(state.reachable, t('cfg.setup.checkReachable'))}
              {row(state.authenticated, t('cfg.setup.checkAuthenticated'))}
            </>
          )}
      {at && state !== 'running' && (
        <Tooltip label={t('cfg.setup.checkAt')}>
          <span className="text-10 text-neutral-600">{t('cfg.setup.checkAtShort', { time: at })}</span>
        </Tooltip>
      )}
      {state !== 'running' && (
        <Tooltip label={t('cfg.setup.recheck')}>
          <button
            onClick={onRerun}
            className="rounded p-0.5 text-neutral-600 transition-colors hover:bg-neutral-800 hover:text-neutral-300"
          >
            <RefreshCw className="size-3" />
          </button>
        </Tooltip>
      )}
    </div>
  );
}
