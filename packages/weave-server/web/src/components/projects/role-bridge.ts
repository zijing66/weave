/* ---- G6 角色可见桥（RPG 稿 §八）派生纯函数：项目行徽章 + 关联角色折叠区 ----
 * 事实基线：出征会话经 projectOfCwd 归一落「目标项目」名下（expeditions.project_id
 * 就是目标项目）；驻家修炼会话在隐藏仓刻意不进列表。此处只做渲染层聚合（零新表），
 * 派生不出的态（修炼中）如实不摆，不猜。 */

/** 项目行出征徽章数 = active 出征指向该项目的会话数（>0 才摆）。 */
export function expeditionBadgeCountOf(
  expeditions: readonly { projectId: number; status: string }[],
  projectId: number,
): number {
  return expeditions.filter((e) => e.projectId === projectId && e.status === 'active').length;
}

/** 关联角色折叠区行：该 house 的 kind:'role' 成员 + 出征态（active 出征 = 出征·目标）。 */
export interface RoleBridgeRow {
  roleId: number;
  name: string;
  /** active 出征的目标项目名（常态至多一支；无 active = null 待命）。 */
  expedition: { target: string } | null;
}

/** 项目行点开的折叠区行（null = 该项目没建房，不摆折叠入口）。 */
export function houseRoleBridgeRowsOf(input: {
  houses: readonly { coreProjectId: number; members: readonly { kind: string; roleId: number | null }[] }[];
  roles: ReadonlyMap<number, { id: number; name: string }>;
  expeditions: readonly { roleId: number; projectId: number; status: string }[];
  projectNames: ReadonlyMap<number, string>;
}, projectId: number): RoleBridgeRow[] | null {
  const house = input.houses.find((h) => h.coreProjectId === projectId);
  if (!house) return null;
  const out: RoleBridgeRow[] = [];
  for (const m of house.members) {
    if (m.kind !== 'role') continue;
    const role = m.roleId != null ? input.roles.get(m.roleId) : undefined;
    if (!role) continue;
    const target = input.expeditions.find(
      (e) => e.roleId === role.id && e.status === 'active' && input.projectNames.has(e.projectId),
    );
    out.push({
      roleId: role.id,
      name: role.name,
      expedition: target ? { target: input.projectNames.get(target.projectId)! } : null,
    });
  }
  return out;
}

/** G6 角色版双路提醒（第二路 = 折叠区角标）：挂在角色头上的待裁态——
 *  goal 停摆（paused/budget_out = 预算续期/降级等上帝）或信箱 pending 且其
 *  input 指到该角色的 goal。返回 true 才摆角标（amber）。 */
export function roleAttentionOf(
  roleId: number,
  input: {
    goals: readonly { id: number; roleId: number; status: string }[];
    pendingDecisions: readonly { action: string; input: string | null }[];
  },
): boolean {
  if (input.goals.some((g) => g.roleId === roleId && (g.status === 'paused' || g.status === 'budget_out'))) {
    return true;
  }
  return input.pendingDecisions.some((d) => {
    if (d.action !== 'budget-renew' && d.action !== 'downgrade' && d.action !== 'goal-change') return false;
    try {
      const parsed = d.input ? (JSON.parse(d.input) as { goalId?: unknown }) : null;
      return parsed != null && parsed.goalId != null && goalHasRole(Number(parsed.goalId), roleId, input.goals);
    } catch {
      return false;
    }
  });
}

function goalHasRole(goalId: number, roleId: number, goals: readonly { id: number; roleId: number }[]): boolean {
  return goals.some((g) => g.id === goalId && g.roleId === roleId);
}
