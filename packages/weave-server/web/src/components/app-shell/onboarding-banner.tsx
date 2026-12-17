import { useState } from 'react';
import type { ProjectRow } from '@/lib/api';
import { navigate } from '@/lib/route';
import { useT } from '@/i18n/I18nProvider';
import { onboardingDismissed, onboardingStarted } from '@/lib/onboarding-flags';
import { Tooltip } from '@/components/ui/tooltip';
import { Sparkles, X } from 'lucide-react';

/**
 * 首启引导行：用户从没跑过 weave init（无 source='init' 的普通项目）时置顶一行——
 * 三步卡退役（2026-12-07 用户裁决：初始化职责已收进资源管理页的配置视图步骤条），
 * 这里只给「去资源管理界面初始化」直达入口；完成 init 或点过关闭（localStorage）即消失。
 */
export function OnboardingBanner({ projects }: { projects: ProjectRow[] }) {
  const t = useT();
  /** 首启引导卡显隐：完成判据看项目行（有 canStartSession 即收）；关闭记忆 localStorage。 */
  const [onboardingOff, setOnboardingOff] = useState(
    () => onboardingDismissed() && onboardingStarted(),
  );
  const normal = projects.filter((p) => !p.hidden && !p.archivedAt);
  const started = normal.some((p) => p.source === 'init');
  if (started || onboardingOff) return null;
  return (
    <div className="pb-3">
      <div className="mx-auto max-w-2xl flex items-center gap-2 rounded-xl border border-mac-accent/20 bg-neutral-900/40 px-3 py-2">
        <Sparkles className="size-4 shrink-0 text-mac-accent" />
        <span className="min-w-0 flex-1 truncate text-xs text-neutral-300">
          {t('onboard.goSetup')}
        </span>
        <button
          onClick={() => {
            setOnboardingOff(true);
            navigate({ kind: 'global', category: 'files' });
          }}
          className="shrink-0 rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
        >
          {t('onboard.goSetupCta')}
        </button>
        <Tooltip label={t('onboard.dismiss')}>
          <button
            onClick={() => setOnboardingOff(true)}
            className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            <X className="size-3.5" />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
