import { useState } from 'react';
import type { AssetAgent, AssetScope, SkillUpdate } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentBadge } from '@/components/AgentBadge';
import { countEffectiveSkills } from '@/lib/skill-stats';
import { StatusPill, statusTone } from '@/components/ui/status-pill';
import { ChevronDown, ChevronRight, FolderTree, Power, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { SkillCard } from './SkillCard';
import {
  SCOPE_LABEL,
  STATE_LABEL,
  nextStateOf,
  type CyclePluginStateFn,
  type OpenDetailFn,
  type SkillGroup,
  type UninstallPluginFn,
} from './skill-grid-model';

/** `已生效 N / M` pill — how many of the listed skills are actually in effect.
 * 配色档（绿/琥珀/灰）与折叠条共用 `ui/status-pill`。 */
export function EffectivePill({ effective, total }: { effective: number; total: number }) {
  const t = useT();
  const title =
    total === 0
      ? t('skillGrid.effNone')
      : effective === total
        ? t('skillGrid.effAll', { n: total })
        : t('skillGrid.effDisabled', { n: total - effective });

  return (
    <StatusPill tone={statusTone(effective, total)} title={title}>
      <Power className="h-3 w-3" />
      {t('skillGrid.effective', { done: effective, total })}
    </StatusPill>
  );
}

/** L2 折叠块：一个插件包（市场里的一个插件文件夹）。 */
export function PackBlock({
  group,
  collapsed,
  onToggle,
  findUpdate,
  onUninstallSkill,
  onOpenDetail,
  onCyclePluginState,
  onUninstallPlugin,
  readOnly,
}: {
  group: SkillGroup;
  collapsed: boolean;
  onToggle: () => void;
  findUpdate: (name: string) => SkillUpdate | undefined;
  onUninstallSkill: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onOpenDetail: OpenDetailFn;
  onCyclePluginState?: CyclePluginStateFn;
  /** 卸载插件包（harness 级，按注册键）；无安装面的 harness（如 codex）门控在
   *  installSurface（installScopes 非空才出按钮）。 */
  onUninstallPlugin?: UninstallPluginFn;
  readOnly?: boolean;
}) {
  const t = useT();
  const fb = useActionFeedback();
  const { show } = useToast();
  const [confirming, setConfirming] = useState(false);
  const isPlugin = group.source.endsWith('-plugin');
  const harness = group.harness;
  // A pack is atomic — its plugin is either enabled or not — so this is either
  // all of its skills or none. Shown anyway so every level reads alike.
  const stats = countEffectiveSkills([group]);
  const canUninstallPack =
    isPlugin && !!group.installSurface && !!onUninstallPlugin && !readOnly && !!group.pluginKey;
  // 逐档循环钮：视图相关档由 CategoryDetail 按摆放元数据随组携带（全局 =
  // user，项目 = project/local），此处不写死档位。
  const canCycle =
    isPlugin && !!harness && !!onCyclePluginState && (group.scopeStates?.length ?? 0) > 0;
  const packUninstallKey = `pack-uninstall:${group.pluginKey ?? '-'}`;
  const packUninstallState = fb.stateOf(packUninstallKey);
  const runUninstallPack = () => {
    if (!group.pluginKey || !onUninstallPlugin) return;
    void fb.run(
      packUninstallKey,
      async () => {
        await onUninstallPlugin(harness, group.pluginKey!);
        show('success', t('skillGrid.packUninstalled', { label: group.label }));
      },
      { fail: (e) => t('errors.uninstallFailed', { error: errorText(e) }) },
    );
  };
  return (
    <div className="rounded-xl border border-edge/[0.06] bg-neutral-900/40 overflow-hidden">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-edge/[0.02] cursor-pointer max-lg:flex-wrap"
      >
        {collapsed ? (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        )}
        <FolderTree className="h-3.5 w-3.5 shrink-0 text-blue-400" />
        <span className="text-xs font-semibold text-neutral-300 truncate">{group.label}</span>
        {/* 注册键 name@marketplace——@后 = 所属市场 = 插件的 namespace（同工具箱行） */}
        {group.pluginKey && (
          <Tooltip label={t('skillGrid.keyTip')} className="shrink-0 min-w-0">
            <span className="block max-w-full truncate font-mono text-10 text-neutral-500">
              {group.pluginKey}
            </span>
          </Tooltip>
        )}
        {/* prominent source tag: 插件 / 本地 + runtime */}
        <Badge variant={isPlugin ? 'mcp' : 'skill'} className="ml-1">
          {isPlugin ? t('skillGrid.plugin') : t('repo.local')}
        </Badge>
        <AgentBadge agent={group.harness} />
        <EffectivePill effective={stats.effective} total={stats.total} />
        {/* 逐档启用覆写循环钮（§4 ②推广）——真 <button>；外层行是 div 避免按钮嵌套。
         * 档位集随组由摆放元数据决定（全局 = user，项目 = project/local），
         * 循环序按行判据：三档三态 / 仅启用面布尔。 */}
        {canCycle && (
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {group.scopeStates!.map((s) => {
              const stateKey = `plugin-state:${harness}:${group.pluginKey}:${s.scope}`;
              return (
                <Tooltip
                  key={s.scope}
                  label={t('skillGrid.enableTip', {
                    scope: t(SCOPE_LABEL[s.scope]),
                    state: t(STATE_LABEL[s.enable]),
                  })}
                  className="shrink-0"
                >
                  <button
                    type="button"
                    disabled={fb.stateOf(stateKey) === 'loading'}
                    onClick={(e) => {
                      e.stopPropagation();
                      void fb.run(
                        stateKey,
                        async () => {
                          await onCyclePluginState!(harness, group.pluginKey!, s.scope, nextStateOf(s));
                        },
                        { fail: (err) => t('errors.pluginToggleFailed', { error: errorText(err) }) },
                      );
                    }}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-10 font-medium disabled:cursor-not-allowed [&_svg]:pointer-events-none',
                      s.enable === 'on'
                        ? 'bg-emerald-900/40 text-emerald-300'
                        : 'bg-neutral-800 text-neutral-500',
                    )}
                  >
                    <FeedbackIcon
                      state={fb.stateOf(stateKey)}
                      className="h-3 w-3"
                      icon={<Power className="h-3 w-3" />}
                    />
                    {t(SCOPE_LABEL[s.scope])}·{t(STATE_LABEL[s.enable])}
                  </button>
                </Tooltip>
              );
            })}
          </span>
        )}
        {/* pack uninstall — harness 注册表级，市场副本保留、可重装。市场源被删后
         * ToolkitSection 不再列出该包，这里是唯一卸载口。 */}
        {canUninstallPack && (
          <Tooltip label={t('skillGrid.uninstallPackTitle')} className={cn('shrink-0', !canCycle && 'ml-auto')}>
            <button
              type="button"
              disabled={packUninstallState === 'loading'}
              onClick={(e) => {
                e.stopPropagation();
                setConfirming(true);
              }}
              className="text-neutral-500 hover:text-red-400 disabled:cursor-not-allowed [&_svg]:pointer-events-none"
            >
              <FeedbackIcon
                state={packUninstallState}
                className="h-3.5 w-3.5"
                icon={<Trash2 className="h-3.5 w-3.5" />}
              />
            </button>
          </Tooltip>
        )}
      </div>
      {group.description && (
        <Tooltip label={group.description} side="top" className="w-full min-w-0">
          <p className="block w-full truncate px-3 pb-2 text-11 text-neutral-500">
            {group.description}
          </p>
        </Tooltip>
      )}
      {!collapsed && (
        <div className="px-3 pb-3 pt-1">
          {group.skills.length === 0 ? (
            <p className="text-xs text-neutral-600 py-2">{t('common.empty')}</p>
          ) : (
            <div className="grid grid-cols-1 gap-3 items-start lg:grid-cols-2">
              {group.skills.map((s) => (
                <SkillCard
                  key={`${s.scope}-${s.harness ?? ''}-${s.name}`}
                  row={s}
                  update={findUpdate(s.name)}
                  canUninstall={false}
                  readOnly={readOnly}
                  onUninstallSkill={onUninstallSkill}
                  onOpenDetail={onOpenDetail}
                />
              ))}
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title={t('skillGrid.uninstallPackTitle')}
        message={t('skillGrid.uninstallPackConfirm', { key: group.pluginKey ?? '' })}
        confirmLabel={t('common.confirm')}
        onConfirm={runUninstallPack}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}
