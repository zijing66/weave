import { useMemo, useState } from 'react';
import type { AssetAgent, AssetScope, SkillUpdate } from '@/lib/api';
import { Tooltip } from '@/components/ui/tooltip';
import { Badge } from '@/components/ui/badge';
import { countEffectiveSkills } from '@/lib/skill-stats';
import { groupByRepo, toggleIn, LOCAL_REPO_KEY } from '@/lib/repo-groups';
import { ChevronDown, ChevronRight, Package, ChevronsUpDown, ChevronsDownUp } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { SkillCard } from './SkillCard';
import { EffectivePill, PackBlock } from './SkillPackBlock';
import type {
  CyclePluginStateFn,
  OpenDetailFn,
  SkillGroup,
  UninstallPluginFn,
} from './skill-grid-model';

export function GroupedSkills({
  groups,
  updates,
  onUninstallSkill,
  onOpenDetail,
  onCyclePluginState,
  onUninstallPlugin,
  readOnly,
}: {
  groups: SkillGroup[];
  updates?: SkillUpdate[];
  onUninstallSkill: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onOpenDetail: OpenDetailFn;
  onCyclePluginState?: CyclePluginStateFn;
  onUninstallPlugin?: UninstallPluginFn;
  /** Read-only context (project view): no pack uninstall, cards tagged 全局；
   *  逐档启用覆写（project/local）仍可写（拍板 7-7：项目下方两档控制）。 */
  readOnly?: boolean;
}) {
  const t = useT();
  const findUpdate = (name: string) => updates?.find((u) => u.name === name);

  // 三级折叠：L1 仓库 namespace → L2 插件包 → L3 技能卡片。
  // 折叠集记「用户打开过的」而非「关掉的」：数据异步到达、切 runtime tab 时，
  // 展开集能保住已展开项，折叠集会因新 key 出现而失忆。
  const repoGroups = useMemo(() => groupByRepo(groups), [groups]);
  const packKeys = useMemo(
    () => groups.map((g) => `${g.source}:${g.pluginKey ?? '-'}`),
    [groups],
  );
  // 「本地」例外地默认展开：那是用户手装的独立技能，进页面就该能看见，
  // 否则首屏是个全折叠的空壳。市场块按用户口径默认折叠。
  const [expandedRepos, setExpandedRepos] = useState<Set<string>>(new Set([LOCAL_REPO_KEY]));
  const [expandedPacks, setExpandedPacks] = useState<Set<string>>(new Set());
  const anyExpanded = expandedRepos.size > 0 || expandedPacks.size > 0;
  /** One button that flips every level between expand-all and collapse-all. */
  const toggleAll = () => {
    if (anyExpanded) {
      setExpandedRepos(new Set());
      setExpandedPacks(new Set());
    } else {
      setExpandedRepos(new Set(repoGroups.map((r) => r.key)));
      setExpandedPacks(new Set(packKeys));
    }
  };

  // How many of the listed skills are actually live. The heading used to carry
  // the total; the pill shows effective/total, so that count would be a repeat.
  const { effective, total } = countEffectiveSkills(groups);

  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2 max-lg:flex-wrap">
        <h2 className="text-xs font-semibold text-neutral-400 uppercase">
          {/* Same name in both modes; `只读` marks the project view, where the
              global groups are shown but not editable. */}
          {t('skillGrid.globalHeading')}
          {readOnly && (
            <span className="ml-1 text-10 text-neutral-600 normal-case">
              {t('skillGrid.readOnly')}
            </span>
          )}
        </h2>
        <div className="ml-auto flex items-center gap-1">
          <EffectivePill effective={effective} total={total} />
          <Tooltip
            label={anyExpanded ? t('skillGrid.collapseAllGroups') : t('skillGrid.expandAllGroups')}
          >
            <button
              onClick={toggleAll}
              className="inline-flex items-center gap-1 rounded-full border border-neutral-600/50 bg-neutral-800 text-neutral-400 px-1.5 py-0.5 text-10 hover:bg-neutral-700"
            >
              {anyExpanded ? (
                <ChevronsDownUp className="h-3 w-3" />
              ) : (
                <ChevronsUpDown className="h-3 w-3" />
              )}
              {anyExpanded ? t('skillGrid.collapseAll') : t('skillGrid.expandAll')}
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="space-y-3">
        {repoGroups.map((repo) => {
          const namespace = repo.namespace;
          const isLocal = namespace === undefined;
          const repoCollapsed = !expandedRepos.has(repo.key);
          const repoStats = countEffectiveSkills(repo.groups);
          const skillCount = repo.groups.reduce((n, g) => n + g.skills.length, 0);
          return (
            <div
              key={repo.key}
              className="rounded-2xl border border-edge/[0.08] bg-neutral-900/60 overflow-hidden"
            >
              <div
                role="button"
                tabIndex={0}
                onClick={() => setExpandedRepos((prev) => toggleIn(prev, repo.key))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setExpandedRepos((prev) => toggleIn(prev, repo.key));
                  }
                }}
                className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-edge/[0.03] cursor-pointer max-lg:flex-wrap"
              >
                {repoCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                )}
                <Package className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                {/* 一级 = 仓库 namespace：市场名原样显示，本地则是一块收敛的个人技能。 */}
                <span className="text-xs font-semibold text-neutral-200 truncate">
                  {isLocal ? t('repo.local') : namespace}
                </span>
                {!isLocal && (
                  <Tooltip label={t('repo.namespaceTip')}>
                    <span className="shrink-0 text-10 text-neutral-600">
                      {t('repo.packCount', { n: repo.groups.length })}
                    </span>
                  </Tooltip>
                )}
                {/* 「本地」= weave 亲手装到全局位置的技能，只有这里我们才决定得了
                    链接还是副本——CC 自有的 plugins/cache 副本不在此列（那是 CC 解引用
                    后自己复制的，提示用户改设置是误导）。 */}
                {isLocal && (
                  <Tooltip label={t('repo.formTip')}>
                    <span className="shrink-0 text-10 text-neutral-600">
                      {t('repo.formLegend')}
                    </span>
                  </Tooltip>
                )}
                <Badge variant="skill" className="ml-1">
                  {skillCount}
                </Badge>
                <EffectivePill effective={repoStats.effective} total={repoStats.total} />
              </div>
              {!repoCollapsed &&
                (isLocal ? (
                  <div className="px-3 pb-3 pt-1">
                    {skillCount === 0 ? (
                      <p className="text-xs text-neutral-600 py-2">{t('common.empty')}</p>
                    ) : (
                      <div className="grid grid-cols-1 gap-3 items-start lg:grid-cols-2">
                        {repo.groups
                          .flatMap((g) => g.skills)
                          .map((s) => (
                            <SkillCard
                              key={`${s.scope}-${s.harness ?? ''}-${s.name}`}
                              row={s}
                              update={findUpdate(s.name)}
                              canUninstall={!readOnly}
                              readOnly={readOnly}
                              onUninstallSkill={onUninstallSkill}
                              onOpenDetail={onOpenDetail}
                            />
                          ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="px-3 pb-3 pt-1 space-y-2">
                    {repo.groups.map((g) => {
                      const packKey = `${g.source}:${g.pluginKey ?? '-'}`;
                      return (
                        <PackBlock
                          key={packKey}
                          group={g}
                          collapsed={!expandedPacks.has(packKey)}
                          onToggle={() => setExpandedPacks((prev) => toggleIn(prev, packKey))}
                          findUpdate={findUpdate}
                          onUninstallSkill={onUninstallSkill}
                          onOpenDetail={onOpenDetail}
                          onCyclePluginState={onCyclePluginState}
                          onUninstallPlugin={onUninstallPlugin}
                          readOnly={readOnly}
                        />
                      );
                    })}
                  </div>
                ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}
