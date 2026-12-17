import { useState } from 'react';
import type { AssetAgent, AssetScope } from '@/lib/api';
import type { MessageKey } from '@/i18n/dict';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { ConfirmDialog } from '@/components/ConfirmDialog';

/** 四档 slider 的档位词表（展示名；位置固定：未装 < local < project < user）。 */
export const LEVELS = ['uninstalled', 'local', 'project', 'user'] as const;
export type InstallLevel = (typeof LEVELS)[number];
const LEVEL_KEY: Record<InstallLevel, MessageKey> = {
  uninstalled: 'market.levelUninstalled',
  local: 'market.levelLocal',
  project: 'market.levelProject',
  user: 'market.levelUser',
};

/** 每落点一条四档滑条（未装→local→project→user；local 仅插件启停链，非插件禁用）。
 *  滑到新档弹 ConfirmDialog 确认后才发装卸动作；已在档位 = 滑动无效。 */
export function InstallLevelSlider({
  name,
  nameTip,
  agent,
  agentScopes,
  currentLevel,
  onChange,
  loading,
}: {
  name: string;
  /** 名称悬停提示（项目行带路径——重名项目靠它区分）。 */
  nameTip?: string;
  agent: AssetAgent;
  /** 该 harness 该类别可装范围（矩阵派生；无该面的档自动禁用）。 */
  agentScopes: AssetScope[];
  currentLevel: InstallLevel;
  onChange: (level: InstallLevel, scope: AssetScope | null) => void;
  loading: boolean;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const [confirm, setConfirm] = useState<{
    level: InstallLevel;
    scope: AssetScope | null;
    uninstall: boolean;
  } | null>(null);

  // 档位可用性：local 只对插件启停链开放（落装仍两档，2026-11-16 定案）；
  // project/user 面缺失自动禁用。
  const enabledOf = (level: InstallLevel): boolean => {
    if (level === 'uninstalled') return true;
    if (level === 'local') return false; // 非插件行落装无 local 档
    return agentScopes.includes(level);
  };

  const tryLevel = (level: InstallLevel): void => {
    if (level === currentLevel) return;
    if (!enabledOf(level)) return;
    if (level === 'uninstalled') {
      // 卸载 = 回到未装：确认后按当前档对应落点卸
      const scope = currentLevel === 'user' ? 'user' : 'project';
      setConfirm({ level, scope, uninstall: true });
    } else {
      setConfirm({ level, scope: level, uninstall: false });
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Tooltip label={nameTip ?? name} side="top" className="w-32 max-w-32 shrink-0">
        <span className="min-w-0 truncate text-11 text-neutral-400">{name}</span>
      </Tooltip>
      <span className="text-10 shrink-0 text-neutral-600">{catalog.labelOf(agent)}</span>
      {/* 分段控制器（segmented control）：选中段浮起白底，禁用段灰字不可点 */}
      <span
        role="radiogroup"
        aria-label={t('market.sliderTip')}
        className="ml-auto inline-flex shrink-0 items-center rounded-md bg-neutral-900 p-0.5"
      >
        {LEVELS.map((lv) => {
          const active = lv === currentLevel;
          const usable = enabledOf(lv);
          const btn = (
            <button
              key={lv}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={loading || (!active && !usable)}
              onClick={() => tryLevel(lv)}
              className={cn(
                'rounded px-1.5 py-0.5 text-10 transition-colors',
                active
                  ? 'bg-neutral-700 text-neutral-100 shadow-sm'
                  : usable
                    ? 'text-neutral-500 hover:text-neutral-300'
                    : 'cursor-not-allowed text-neutral-700',
              )}
            >
              {t(LEVEL_KEY[lv])}
            </button>
          );
          return !usable && lv !== 'uninstalled' ? (
            <Tooltip
              key={lv}
              label={t('market.sliderDisabledScope', { level: t(LEVEL_KEY[lv]) })}
              side="top"
            >
              {btn}
            </Tooltip>
          ) : (
            btn
          );
        })}
      </span>
      <ConfirmDialog
        open={confirm !== null}
        title={t(confirm?.uninstall ? 'market.confirmUninstallTitle' : 'market.confirmInstallTitle')}
        message={
          confirm === null
            ? ''
            : confirm.uninstall
              ? t('market.confirmUninstallMsg', {
                  name,
                  dest:
                    confirm.scope === 'user'
                      ? t('market.destGlobal')
                      : t('market.scopeProject'),
                })
              : t('market.confirmInstallMsg', {
                  name,
                  dest: confirm.scope === 'user' ? t('market.destGlobal') : t('market.scopeProject'),
                })
        }
        confirmLabel={t(confirm?.uninstall ? 'market.confirmUninstallTitle' : 'market.confirmInstallTitle')}
        onConfirm={() => {
          if (confirm) onChange(confirm.level, confirm.scope);
        }}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}
