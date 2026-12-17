import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  OrchestrationRow,
  SessionRow,
} from '@/lib/api';
import { useBackPop } from '@/lib/back-pop';
import type { TFunc } from '@/i18n/t';
import { graphDirections, validateDraft, type OrchDraft } from '../orchestration-graph';
import { serialize, type Editing } from '../orchestration-canvas-nodes';

export interface ConfirmState {
  title: string;
  message: string;
  confirmLabel: string;
  action: () => void;
}

/** 编辑态 / 面板 / 选中态：草稿、脏标记、校验、触发器与弹层开关。 */
export function useOrchEditState({
  projectId,
  list,
  sessionById,
  groupProjects,
  t,
}: {
  projectId: number | null;
  list: OrchestrationRow[] | null;
  sessionById: ReadonlyMap<string, SessionRow>;
  groupProjects: boolean;
  t: TFunc;
}) {
  const [editing, setEditing] = useState<Editing | null>(null);
  /** 画布全屏（对话弹窗同款语义）：编辑表单贴屏右侧才有地方摆。 */
  const [canvasFull, setCanvasFull] = useState(false);
  /** 图上选中的东西（会话 id / 边的原始 id）：右侧检查器跟着它长。 */
  const [sel, setSel] = useState<{ kind: 'node' | 'edge'; id: string } | null>(null);
  /** 总览里点开的首节点（编辑/新建编排面板挂在它上面）。 */
  const [entryPick, setEntryPick] = useState<string | null>(null);
  /** 总览里点开的连接点（那条连线在各编排里的正文，只读）。 */
  const [edgeInfo, setEdgeInfo] = useState<string | null>(null);
  const [triggerText, setTriggerText] = useState('');
  /** 手动触发的入口子集（null = 全部 session 入口）；仅入口 ≥ 2 时出选择面。 */
  const [triggerEntries, setTriggerEntries] = useState<string[] | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [cronOpen, setCronOpen] = useState(false);
  const [edgeError, setEdgeError] = useState<string | null>(null);
  // 破坏性动作走应用内确认弹窗（原生 confirm/alert 一律不用）。
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const draft = editing?.draft ?? null;
  const dirty = editing != null && serialize(editing.draft) !== editing.base;
  const order = editing?.id ?? null;

  const patch = useCallback((fn: (d: OrchDraft) => OrchDraft): void => {
    setEditing((prev) => (prev ? { ...prev, draft: fn(prev.draft) } : prev));
  }, []);

  useEffect(() => {
    if (list === null) return;
    setEditing((prev) => {
      if (prev) {
        // 新建中的草稿不抢；选中的那份被删（或换了范围）才清掉。
        if (prev.id == null) return prev;
        return list.some((row) => row.id === prev.id) ? prev : null;
      }
      // 默认不选：总览模式展示所有编排（点节点/编排名才进入某一份）。
      return null;
    });
  }, [list]);

  useEffect(() => {
    setSel(null);
    setEntryPick(null);
    setEdgeInfo(null);
  }, [order]);

  // 移动端返回键/侧滑逐层退：全屏 → 编辑中的编排（脏草稿先弹确认）→ 关画布。
  // 没开任何东西时不占返回键。
  useBackPop(canvasFull || editing != null, () => {
    if (canvasFull) {
      setCanvasFull(false);
      return true;
    }
    if (dirty) {
      setConfirmState({
        title: t('orch.dirtyCloseTitle'),
        message: t('orch.dirtyCloseConfirm'),
        confirmLabel: t('orch.dirtyCloseAction'),
        action: () => setEditing(null),
      });
      return true;
    }
    setEditing(null);
    return true;
  });

  const check = draft ? validateDraft(draft) : null;
  /** 项目视图的入口 session 必须属于本项目（中间节点可跨项目）；全局不限。 */
  const entryProjectsMisplaced = useMemo(() => {
    if (!draft || groupProjects) return false;
    const { entries } = graphDirections(draft.nodes, draft.edges);
    return entries.some((n) => {
      if (n.kind !== 'session') return false;
      const row = sessionById.get(n.id);
      return row == null || row.projectId !== projectId;
    });
  }, [draft, groupProjects, sessionById, projectId]);
  const manualEntryChoices = useMemo(
    () => (draft ? graphDirections(draft.nodes, draft.edges).entries : []),
    [draft],
  );
  /** 编辑中的草稿是否没有任何 session 节点（纯 webhook/trigger）→ 服务端要求显式 projectId。 */
  const needsProject = !!draft && !draft.nodes.some((n) => n.kind === 'session');
  /** 当前列表里这份编排的行（启用开关读它，编辑态的 enabled 不进 draft）。 */
  const current = (list ?? []).find((row) => row.id === order) ?? null;
  const nextRunAt = useMemo(
    () => (list ?? []).find((r) => r.id === order)?.nextRunAt ?? null,
    [list, order],
  );

  // 图上选中的东西（选中态即编辑态：节点改归属/删、边改正文/删）。
  const selNode =
    sel?.kind === 'node' && draft?.nodes.some((n) => n.id === sel.id) ? sel.id : null;
  const selNodeKind = selNode ? draft?.nodes.find((n) => n.id === selNode)?.kind ?? null : null;
  const selEdge =
    sel?.kind === 'edge' ? (draft?.edges.find((e) => e.id === sel.id) ?? null) : null;
  const selNodeOut = selNode ? (draft?.edges ?? []).filter((e) => e.from === selNode) : [];

  /** 项目视图里入口 session 落到了别的项目上（中间节点跨项目是允许的）。 */
  const statusText =
    edgeError ??
    (entryProjectsMisplaced
      ? t('orch.startNeeded')
      : check && !check.ok
        ? check.error
        : t('orch.hint'));
  const statusWarn = !!edgeError || entryProjectsMisplaced || (!!check && !check.ok);

  return {
    editing,
    setEditing,
    draft,
    dirty,
    order,
    patch,
    check,
    entryProjectsMisplaced,
    statusText,
    statusWarn,
    manualEntryChoices,
    needsProject,
    current,
    nextRunAt,
    canvasFull,
    setCanvasFull,
    sel,
    setSel,
    entryPick,
    setEntryPick,
    edgeInfo,
    setEdgeInfo,
    triggerText,
    setTriggerText,
    triggerEntries,
    setTriggerEntries,
    pickerOpen,
    setPickerOpen,
    cronOpen,
    setCronOpen,
    edgeError,
    setEdgeError,
    confirmState,
    setConfirmState,
    selNode,
    selNodeKind,
    selEdge,
    selNodeOut,
  };
}
