import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'js-yaml';
import type { WeaveServerDeps } from '../../daemon/server.js';
import {
  RpgGrowthRepository,
  RpgHexagramRepository,
  RpgRoleRepository,
  RpgScoreRepository,
  HEXAGON_DIMS,
  type Hexagon,
} from '../roles.js';
import { RpgHouseRepository } from '../houses.js';
import type { ProgressDeps } from '../progress-store.js';
import { RpgAchievementRepository, RpgXpRepository } from '../progress-store.js';

export interface RpgRouteContext {
  deps: WeaveServerDeps;
  roles: RpgRoleRepository;
  growth: RpgGrowthRepository;
  scores: RpgScoreRepository;
  hexagram: RpgHexagramRepository;
}

export function rpgRouteContextOf(deps: WeaveServerDeps): RpgRouteContext {
  const roles = deps.rpgRoles!;
  return {
    deps,
    roles,
    growth: deps.rpgGrowth ?? new RpgGrowthRepository(roles.db),
    scores: deps.rpgScores ?? new RpgScoreRepository(roles.db),
    hexagram: deps.rpgHexagram ?? new RpgHexagramRepository(roles.db),
  };
}

export function rpgDepsOf(deps: WeaveServerDeps): {
  roles: RpgRoleRepository;
  growth: RpgGrowthRepository;
} | null {
  if (!deps.rpgRoles) return null;
  return { roles: deps.rpgRoles, growth: deps.rpgGrowth ?? new RpgGrowthRepository(deps.rpgRoles.db) };
}

export function parseHexagon(raw: unknown): Hexagon | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const out = {} as Record<string, number>;
  for (const dim of HEXAGON_DIMS) {
    const v = obj[dim];
    if (typeof v !== 'number') return undefined;
    out[dim] = v;
  }
  return out as Hexagon;
}

/** 派生面 deps（RPG-3）：库连接 + 成长仓储 + 快照仓储（缺省自建，同库连接）。 */
export function progressDepsOf(deps: WeaveServerDeps): ProgressDeps {
  const roles = deps.rpgRoles!;
  return {
    db: roles.db,
    growth: deps.rpgGrowth ?? new RpgGrowthRepository(roles.db),
    achievements: deps.rpgAchievements ?? new RpgAchievementRepository(roles.db),
    xp: deps.rpgXp ?? new RpgXpRepository(roles.db),
  };
}

/** 房详情 = 房行 + 成员行（team 名册 live 展开的数据面：成员行随库现读，不拍快照）。 */
export function houseWithMembers(houses: RpgHouseRepository, houseId: number) {
  const house = houses.getById(houseId)!;
  return { ...house, members: houses.listMembers(houseId) };
}

/** 团队名 → kebab-case 文件名（formTeam 的词法闸复用口径；非法字符压 '-'）。 */
export function kebabOf(team: string): string {
  return (
    team
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'team'
  );
}

/** 读协调者 teams/<name>.yaml 的 roles 条目（文件即事实；读不到 = 空数组）。 */
export function readTeamRoles(rolesRoot: string | undefined, name: string): Array<{ role: string; module?: string }> {
  if (!rolesRoot) return [];
  try {
    const file = path.join(rolesRoot, '..', 'coordinator', 'teams', `${name}.yaml`);
    const doc = yaml.load(readFileSync(file, 'utf-8')) as { roles?: unknown } | null;
    if (!Array.isArray(doc?.roles)) return [];
    return (doc!.roles as Array<{ role?: unknown; module?: unknown }>)
      .filter((r) => r != null && typeof r.role === 'string')
      .map((r) => ({ role: r.role as string, ...(typeof r.module === 'string' ? { module: r.module } : {}) }));
  } catch {
    return [];
  }
}
