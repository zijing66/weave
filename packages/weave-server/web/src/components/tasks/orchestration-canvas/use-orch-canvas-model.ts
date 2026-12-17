import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { OrchestrationNode, OrchestrationRow, SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import type { TFunc } from '@/i18n/t';
import { mergeOrchestrations, type MergedOrchEdge } from '../orchestration-graph';
import { layoutOrchestrationCanvas } from '../orchestration-canvas-layout';
import type { Editing } from '../orchestration-canvas-nodes';
import type { OrchDraft } from '../orchestration-graph';

export interface OrchCanvasModel {
  sessionQuery: string;
  setSessionQuery: (value: string) => void;
  projectQuery: string;
  setProjectQuery: (value: string) => void;
  orchQuery: string;
  setOrchQuery: (value: string) => void;
  lrMode: boolean;
  setLrMode: Dispatch<SetStateAction<boolean>>;
  groupTouched: Set<number> | null;
  setGroupTouched: Dispatch<SetStateAction<Set<number> | null>>;
  expandedGroups: ReadonlySet<number> | null;
  visible: { nodes: OrchDraft['nodes']; edges: OrchDraft['edges'] } | null;
  overview: {
    rows: OrchestrationRow[];
    merged: ReturnType<typeof mergeOrchestrations>;
    nodes: OrchestrationNode[];
    edges: MergedOrchEdge[];
  } | null;
  canvasSessions: Map<string, { sessionId: string; title: string | null; projectId: number | null }>;
  groupCounts: Map<number, number>;
  collapsedFrom: (counts: ReadonlyMap<number, number>) => ReadonlySet<number>;
  collapsedGroups: ReadonlySet<number>;
  laidOverview: {
    laid: ReturnType<typeof layoutOrchestrationCanvas>;
    counts: Map<number, number>;
  } | null;
  projectName: (id: number | null) => string;
}

/** 画布筛选 / 合并图 / 布局派生态：筛选态与分组收起都归这里。 */
export function useOrchCanvasModel({
  projectId,
  projects,
  list,
  editing,
  draft,
  order,
  sessionById,
  groupProjects,
  t,
}: {
  projectId: number | null;
  projects: { id: number; name: string }[];
  list: OrchestrationRow[] | null;
  editing: Editing | null;
  draft: OrchDraft | null;
  order: number | null;
  sessionById: ReadonlyMap<string, SessionRow>;
  groupProjects: boolean;
  t: TFunc;
}): OrchCanvasModel {
  // ---- 画布范围：筛选 + 分组收起 ----
  const [sessionQuery, setSessionQuery] = useState('');
  const [projectQuery, setProjectQuery] = useState('');
  /** 总览的编排名筛选（空 = 全部编排参与合并）。 */
  const [orchQuery, setOrchQuery] = useState('');
  /** 用户亲手翻过的分组；null = 还没动过（编辑画布只展开起点所在的项目，总览全展开）。 */
  const [groupTouched, setGroupTouched] = useState<Set<number> | null>(null);
  /** 总览 LR 自动布局模式（卡片内视图态，不进 URL）：拓扑分列从左往右 + 边条件标注。 */
  const [lrMode, setLrMode] = useState(false);

  /** 换一份编排：分组的「翻动」记录回到未动过。 */
  useEffect(() => setGroupTouched(null), [order]);

  const projectName = useCallback(
    (id: number | null): string =>
      (id == null ? undefined : projects.find((p) => p.id === id)?.name) ??
      t('orch.unknownProject'),
    [projects, t],
  );

  /** 默认展开的分组 = 第一个 session 节点所属项目（没定过就都收着）。 */
  const primaryProject = useMemo(() => {
    const first = draft?.nodes.find((n) => n.kind === 'session');
    return first ? (sessionById.get(first.id)?.projectId ?? null) : null;
  }, [draft?.nodes, sessionById]);

  /** 展开集：null = 未收窄（总览默认全展开）。 */
  const expandedGroups = useMemo<ReadonlySet<number> | null>(
    () =>
      groupTouched ?? (draft ? new Set(primaryProject == null ? [] : [primaryProject]) : null),
    [groupTouched, draft, primaryProject],
  );

  /** 节点筛选谓词（编辑画布与总览共用）：会话名/节点 id 命中 + 全局视图的项目过滤。 */
  const nodeMatches = useCallback(
    (node: OrchestrationNode): boolean => {
      const q = sessionQuery.trim().toLowerCase();
      const pq = projectQuery.trim().toLowerCase();
      const row = node.kind === 'session' ? sessionById.get(node.id) : undefined;
      const label =
        node.kind === 'webhook'
          ? t('orch.webhookEntry')
          : sessionLabel(row?.title ?? null, node.id);
      if (q && !label.toLowerCase().includes(q) && !node.id.toLowerCase().includes(q)) {
        return false;
      }
      if (groupProjects && pq) {
        return projectName(row?.projectId ?? null).toLowerCase().includes(pq);
      }
      return true;
    },
    [sessionQuery, projectQuery, sessionById, groupProjects, projectName, t],
  );

  const visible = useMemo(() => {
    if (!draft) return null;
    return { nodes: draft.nodes.filter(nodeMatches), edges: draft.edges };
  }, [draft, nodeMatches]);

  /**
   * 总览（未选编排的默认面）：跨编排合并成一张图——节点按 id 去重（同一会话
   * 一个节点，跨编排 n:n 扇入扇出）、边按端点对合并；编排名筛选先收窄参与合并
   * 的编排，会话/项目筛选再裁节点（端点被裁掉的边跟着退场）。
   */
  const overview = useMemo(() => {
    if (list == null || editing != null) return null;
    const oq = orchQuery.trim().toLowerCase();
    const rows = list.filter((row) => !oq || (row.name || '').toLowerCase().includes(oq));
    const merged = mergeOrchestrations(
      rows.map((row) => ({ orchId: row.id, nodes: row.nodes, edges: row.edges })),
    );
    const nodes = merged.nodes.filter(nodeMatches);
    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges = merged.edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
    return { rows, merged, nodes, edges };
  }, [list, editing, orchQuery, nodeMatches]);

  const canvasSessions = useMemo(() => {
    const m = new Map<string, { sessionId: string; title: string | null; projectId: number | null }>();
    const nodes = draft?.nodes ?? overview?.nodes ?? [];
    for (const node of nodes) {
      if (node.kind !== 'session') continue;
      const row = sessionById.get(node.id);
      m.set(node.id, {
        sessionId: node.id,
        title: row?.title ?? null,
        projectId: row?.projectId ?? null,
      });
    }
    // webhook/trigger 虚节点跟着编排走：编辑面 = 这份编排的项目；总览 = 含它的第一份编排的项目。
    for (const node of nodes) {
      if (node.kind === 'session') continue;
      const pid =
        draft != null
          ? (order != null
              ? (list?.find((r) => r.id === order)?.projectId ?? null)
              : (projectId ?? null))
          : (overview?.rows.find((r) => r.id === (overview.merged.orchIdsOf.get(node.id) ?? [])[0])
              ?.projectId ?? null);
      m.set(node.id, { sessionId: node.id, title: null, projectId: pid });
    }
    return m;
  }, [draft, overview, sessionById, order, list, projectId]);

  const groupCounts = useMemo(() => {
    const m = new Map<number, number>();
    for (const node of visible?.nodes ?? []) {
      const pid = canvasSessions.get(node.id)?.projectId ?? 0;
      m.set(pid, (m.get(pid) ?? 0) + 1);
    }
    return m;
  }, [visible, canvasSessions]);

  /** 收起的分组（counts = 当前面板的节点计数）：总览未动过 = 一个不收。 */
  const collapsedFrom = useCallback(
    (counts: ReadonlyMap<number, number>): ReadonlySet<number> => {
      if (!groupProjects) return new Set<number>();
      const open = expandedGroups ?? new Set(counts.keys());
      return new Set([...counts.keys()].filter((id) => !open.has(id)));
    },
    [groupProjects, expandedGroups],
  );

  const collapsedGroups = useMemo(
    () => collapsedFrom(groupCounts),
    [collapsedFrom, groupCounts],
  );

  // ---- 画布布局 ----
  const laidOverview = useMemo(() => {
    if (!overview) return null;
    const counts = new Map<number, number>();
    for (const node of overview.nodes) {
      const pid = canvasSessions.get(node.id)?.projectId ?? 0;
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
    const laid = layoutOrchestrationCanvas({
      nodes: overview.nodes,
      edges: overview.edges.map((e) => ({
        id: `${e.from}->${e.to}`,
        from: e.from,
        to: e.to,
        text: e.pairs[0]?.text ?? '',
      })),
      sessions: canvasSessions,
      groupProjects,
      collapsed: collapsedFrom(counts),
    });
    return { laid, counts };
  }, [overview, sessionById, canvasSessions, groupProjects, collapsedFrom]);

  return {
    sessionQuery,
    setSessionQuery,
    projectQuery,
    setProjectQuery,
    orchQuery,
    setOrchQuery,
    lrMode,
    setLrMode,
    groupTouched,
    setGroupTouched,
    expandedGroups,
    visible,
    overview,
    canvasSessions,
    groupCounts,
    collapsedFrom,
    collapsedGroups,
    laidOverview,
    projectName,
  };
}
