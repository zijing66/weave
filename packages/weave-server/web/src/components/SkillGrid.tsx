import type { AssetAgent, AssetScope, SkillUpdate } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { SkillCard } from './assets/SkillCard';
import { GroupedSkills } from './assets/GroupedSkills';
import type {
  CyclePluginStateFn,
  OpenDetailFn,
  SkillGroup,
  SkillRow,
  UninstallPluginFn,
} from './assets/skill-grid-model';

export type { SkillRow, OpenDetailFn, SkillGroup, GroupScopeState } from './assets/skill-grid-model';
export { groupSkillRows } from './assets/skill-grid-model';

export function SkillGrid({
  skills,
  groups,
  globalGroupsReadOnly,
  updates,
  empty,
  onUninstallSkill,
  onOpenDetail,
  onCyclePluginState,
  onUninstallPlugin,
}: {
  /** Flat skill list (project mode). */
  skills?: SkillRow[];
  /** Grouped skills (global mode). When present, renders collapsible groups. */
  groups?: SkillGroup[];
  /** Global skill groups shown read-only beneath the project list (project
   * mode): tagged 全局, no pack uninstall；project/local 档启用覆写仍可写
   *  （拍板 7-7：项目下方两档控制）。 */
  globalGroupsReadOnly?: SkillGroup[];
  /** Update info already filtered to this mode's scope. */
  updates?: SkillUpdate[];
  empty: string;
  onUninstallSkill: (name: string, scope: AssetScope, harness: AssetAgent) => void | Promise<void>;
  onOpenDetail: OpenDetailFn;
  /** 三档启用覆写循环（§4 ②推广）：交语义（档位 + 下一态），落盘与刷新由 App 统一。 */
  onCyclePluginState?: CyclePluginStateFn;
  /** 卸载 CC 插件包（harness 级，按注册键）；仅 claude-plugin 组消费。 */
  onUninstallPlugin?: UninstallPluginFn;
}) {
  const t = useT();
  const findUpdate = (name: string) => updates?.find((u) => u.name === name);

  // --- global mode: editable collapsible groups ---
  if (groups !== undefined && groups.length > 0) {
    return (
      <GroupedSkills
        groups={groups}
        updates={updates}
        onUninstallSkill={onUninstallSkill}
        onOpenDetail={onOpenDetail}
        onCyclePluginState={onCyclePluginState}
        onUninstallPlugin={onUninstallPlugin}
      />
    );
  }

  // --- project mode: flat project skills + optional read-only global groups ---
  const hasProject = !!skills && skills.length > 0;
  const hasGlobalRO = !!globalGroupsReadOnly && globalGroupsReadOnly.length > 0;
  if (!hasProject && !hasGlobalRO) {
    return (
      <p className="text-xs text-neutral-600 border border-dashed border-edge/[0.06] rounded-md p-3">
        {empty}
      </p>
    );
  }
  return (
    <div className="space-y-4">
      {hasProject && (
        <section className="space-y-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold text-neutral-400 uppercase">{t('skillGrid.projectHeading')}</h2>
            {/* Project skills have no enable toggle, so this is a count, not
                an effectiveness ratio — same pill shape as the global section
                so the two rows read as one family. */}
            <span className="ml-auto rounded-full bg-neutral-800/60 text-neutral-400 px-1.5 py-0.5 text-10 font-medium tabular-nums">
              {skills!.length}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 items-start lg:grid-cols-2">
            {skills!.map((s) => (
              <SkillCard
                key={`${s.scope}-${s.name}`}
                row={s}
                update={findUpdate(s.name)}
                canUninstall={s.scope === 'project'}
                onUninstallSkill={onUninstallSkill}
                onOpenDetail={onOpenDetail}
              />
            ))}
          </div>
        </section>
      )}
      {hasGlobalRO && (
        <GroupedSkills
          groups={globalGroupsReadOnly!}
          updates={updates}
          onUninstallSkill={onUninstallSkill}
          onOpenDetail={onOpenDetail}
          onCyclePluginState={onCyclePluginState}
          readOnly
        />
      )}
    </div>
  );
}
