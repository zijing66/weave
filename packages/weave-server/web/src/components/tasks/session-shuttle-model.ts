import type { ProjectRow, SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import { cn } from '@/lib/utils';

/** 隐藏过滤的唯一判据（纯函数供单测；与 ProjectList.visibleProjectsOf 同口径）。 */
export function shuttleVisibleProjects(projects: readonly ProjectRow[]): ProjectRow[] {
  return projects.filter((p) => !p.hidden);
}

/**
 * 落定引用名 = 宿主当前生效名（`effectiveTitle`），不是行上展示的 title——
 * 改名待生效时 title 已是新名，但宿主 SendMessage 按名字寻址、还认旧名；
 * 行展示仍用 title（用户看到的是自己改的名）。
 */
export function refNameOf(s: SessionRow): string {
  return sessionLabel(s.effectiveTitle ?? s.title, s.sessionId);
}

/** 选择器行展示名：库 title 优先（改名待生效时用户看到的是新名），无 title 才用宿主名（同样清洗嵌套引用）。 */
export function shuttleSessionLabel(s: {
  sessionId: string;
  title: string | null;
  effectiveTitle?: string | null;
}): string {
  return sessionLabel(s.title ?? s.effectiveTitle ?? null, s.sessionId);
}

export interface ShuttleGroup {
  projectId: number | null;
  name: string;
  rows: SessionRow[];
  superagent: boolean;
}

export interface ShuttlePickedSession {
  sessionId: string;
  name: string;
  project?: string;
}

export interface ShuttlePickedProject {
  projectId: number;
  name: string;
}

/** 项目桶：projectId → 该项目的会话（最近活跃在前）。无名项目垫底成「未归属」。
 *  隐藏项目（内建仓库）的会话整桶不进候选；已收纳行不进行集但仍保留项目桶
 *  （项目里只有已收纳会话时左栏也要进得去展开）。 */
export function buildShuttleGroups(deps: {
  sessions: readonly SessionRow[];
  visibleProjects: readonly ProjectRow[];
  hiddenProjectIds: ReadonlySet<number>;
  projectName: ReadonlyMap<number, string>;
  noProjectLabel: string;
  archivedIds?: ReadonlySet<string>;
}): ShuttleGroup[] {
  const { sessions, visibleProjects, hiddenProjectIds, projectName, noProjectLabel, archivedIds } = deps;
  const byProject = new Map<number | null, SessionRow[]>();
  for (const s of sessions) {
    const key = s.projectId ?? null;
    if (key != null && hiddenProjectIds.has(key)) continue;
    const list = byProject.get(key);
    if (archivedIds?.has(s.sessionId)) {
      if (!list) byProject.set(key, []);
      continue;
    }
    if (list) list.push(s);
    else byProject.set(key, [s]);
  }
  for (const list of byProject.values()) {
    list.sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : -1));
  }
  // 项目顺序与用户的项目列表一致（左栏同源），无名项目垫底
  const keys = [...byProject.keys()].sort((a, b) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return visibleProjects.findIndex((p) => p.id === a) - visibleProjects.findIndex((p) => p.id === b);
  });
  return keys.map((id) => ({
    projectId: id,
    name: id === null ? noProjectLabel : (projectName.get(id) ?? `#${id}`),
    rows: byProject.get(id)!,
    // 「引用整个项目」入口只给内建超级代理仓（项目引用的消费者是上帝/协调链）
    superagent: id != null && visibleProjects.find((p) => p.id === id)?.superagent === true,
  }));
}

/** 搜索态：非空 = 跨全部项目平铺（层级两栏让位给单一结果列表）。隐藏项目的会话不进候选。 */
export function filterShuttleSessions(
  sessions: readonly SessionRow[],
  hiddenProjectIds: ReadonlySet<number>,
  query: string,
): SessionRow[] | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  return sessions.filter((s) => {
    if (s.projectId != null && hiddenProjectIds.has(s.projectId)) return false;
    const label = shuttleSessionLabel(s).toLowerCase();
    return label.includes(q) || s.sessionId.toLowerCase().includes(q);
  });
}

/** 行高亮：焦点行 = 实底 + **左缘竖条**（三像素 accent，颜色随栏——项目蓝 /
 *  会话紫，两栏各自的焦点色不同进一步拉开）+ 亮字；非焦点栏淡底。原先两栏只差
 *  一档底色，看不出 ←→ 的焦点在哪边（用户实测反馈）。 */
export function shuttleRowClass(focused: boolean, accent: 'project' | 'session'): string {
  return focused
    ? cn(
        'relative text-neutral-100',
        accent === 'project' ? 'bg-cyan-500/20' : 'bg-violet-500/20',
      )
    : accent === 'project'
      ? 'bg-cyan-500/[0.05] text-neutral-300'
      : 'bg-violet-500/[0.07] text-neutral-200';
}

/** 焦点行的左缘竖条（绝对定位覆盖整行高）：颜色即焦点色。 */
export function shuttleFocusBar(accent: 'project' | 'session'): string {
  return accent === 'project' ? 'bg-cyan-400' : 'bg-violet-400';
}
