import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { usePreviewTargets } from '@/lib/preview-targets-store';
import { previewableTargetCount } from '@/components/preview/preview-target';
import { openPreviewWall } from '@/components/preview-wall-store';
import { Globe, Monitor, Settings } from 'lucide-react';
import { PopupWindowsPanel } from '@/components/popup/compose/PopupWindowsPanel';
import { cardSurfaceClass } from './card-surface';
import { QuickButton } from './quick-button';

/** 左栏「全局配置」伪项目卡（预览墙入口 + 功能设置入口）。 */
export function GlobalConfigCard({
  globalActive,
  onSelectGlobal,
  onOpenFeatureSettings,
}: {
  globalActive: boolean;
  onSelectGlobal: () => void;
  onOpenFeatureSettings?: () => void;
}) {
  const t = useT();
  const { targets: previewTargets } = usePreviewTargets();
  const previewCount = previewableTargetCount(previewTargets);
  return (
    <>
      {/* 全局配置 */}
      <p className="px-4 pt-2 pb-1 text-11 text-neutral-500 uppercase tracking-wide">
        {t('project.globalConfig')}
      </p>
      <div className="px-2">
        <div className={cardSurfaceClass(globalActive)}>
          <button
            onClick={onSelectGlobal}
            className="w-full flex items-center gap-2 rounded-t-xl px-2 py-2 text-left transition-colors duration-200 hover:bg-edge/[0.04]"
          >
            <Globe
              className={cn(
                'h-3.5 w-3.5 shrink-0',
                globalActive ? 'text-emerald-400' : 'text-neutral-500',
              )}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{t('project.globalConfig')}</span>
              <span className="block text-11 text-neutral-500">
                {t('project.globalSubtitle')}
              </span>
            </span>
          </button>
          <div className="flex items-center gap-1 px-2 pb-1 pl-9">
            <span className="relative inline-flex">
              <QuickButton
                tooltip={previewCount > 0 ? t('preview.openCount', { n: previewCount }) : t('preview.open')}
                onClick={() => openPreviewWall()}
              >
                <Monitor className={cn('h-3.5 w-3.5', previewCount > 0 && 'text-emerald-400')} />
              </QuickButton>
              {previewCount > 0 && (
                <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
                  {previewCount}
                </span>
              )}
            </span>
            <PopupWindowsPanel />
            <QuickButton tooltip={t('processInject.open')} onClick={() => onOpenFeatureSettings?.()}>
              <Settings className="h-3.5 w-3.5" />
            </QuickButton>
          </div>
        </div>
      </div>
    </>
  );
}
