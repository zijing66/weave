import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SessionRow } from '@/lib/api';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { useShuttleData } from './use-shuttle-data';
import { useFederatedPeerBuckets } from './use-federated-peers';

/**
 * `#` 会话引用选择器的数据面与落定动作：项目清单（pane 独立拉 / 主窗走
 * TanStack 缓存）、联邦对端账、候选会话（排除当前会话）、superagent 标题
 * 判定与四种落定回调（会话/会话批/项目/项目批）。
 */
export function useConvShuttle(deps: {
  sessionId: string;
  projectId: number;
  pane?: boolean;
  sessions: SessionRow[] | null;
  sessionRow: SessionRow | null;
  sessionPickerOpen: boolean;
  insertSessionTarget: (sessionId: string, name: string) => void;
  insertProjectTarget: (projectId: string, name: string) => void;
  setSessionPickerOpen: (open: boolean) => void;
}) {
  const {
    sessionId,
    projectId,
    pane,
    sessions,
    sessionRow,
    sessionPickerOpen,
    insertSessionTarget,
    insertProjectTarget,
    setSessionPickerOpen,
  } = deps;
  // 项目 + 联邦账（`#` 选择器的数据面）：主窗常拉 TanStack 缓存；pane 每窗拉一次
  // 项目清单（staleTime Infinity + sessionStorage 种子先行，很轻）。
  const shuttle = useShuttleData(pane === true);
  const federatedMain = useFederatedPeerBuckets(!pane && sessionPickerOpen);
  const projectsMainQuery = useQuery({ ...PROJECTS_QUERY, enabled: !pane });
  const projects = pane ? shuttle.projects : projectsMainQuery.data;

  /** `#` 选择器的入参：只在它开着时有意义，但新数组引用会打穿子组件的 memo
   *  （父组件每次击键、每条 SSE 帧都会重渲染）。 */
  const shuttleCandidates = useMemo(
    () => (sessions ?? []).filter((s) => s.sessionId !== sessionId),
    [sessions, sessionId],
  );
  const federatedPeers = pane ? shuttle.federatedPeers : federatedMain;
  const shuttleProjects = useMemo(() => projects ?? [], [projects]);
  const shuttleProjectId = projectId;
  const handleShuttlePick = useCallback(
    (picked: string, name: string) => {
      insertSessionTarget(picked, name);
      setSessionPickerOpen(false);
    },
    [insertSessionTarget, setSessionPickerOpen],
  );
  /** 整批落定（Space 多选）：按勾选序逐枚插入（每枚自带前后空格，连排也合法）。 */
  const handleShuttlePickBatch = useCallback(
    (items: ReadonlyArray<{ sessionId: string; name: string }>) => {
      for (const it of items) insertSessionTarget(it.sessionId, it.name);
      setSessionPickerOpen(false);
    },
    [insertSessionTarget, setSessionPickerOpen],
  );
  /** 引用整个项目（青色标注胶囊 `#p<id>「名」`，纯上下文——模型自己读项目）。 */
  const handleShuttlePickProject = useCallback(
    (projectId: number, name: string) => {
      insertProjectTarget(String(projectId), name);
      setSessionPickerOpen(false);
    },
    [insertProjectTarget, setSessionPickerOpen],
  );
  /** 项目整批落定（Space 多选项目后 Enter）：按勾选序逐枚插入。 */
  const handleShuttlePickProjectsBatch = useCallback(
    (items: ReadonlyArray<{ projectId: number; name: string }>) => {
      for (const it of items) insertProjectTarget(String(it.projectId), it.name);
      setSessionPickerOpen(false);
    },
    [insertProjectTarget, setSessionPickerOpen],
  );
  /** 标题换 superagent 版（「引用项目/会话」）：当前会话属于内建超级代理仓才换。 */
  const superagentTitle = useMemo(
    () => sessionRow != null
      ? (projects ?? []).some((p) => p.superagent && p.id === shuttleProjectId)
      : false,
    [sessionRow, projects, shuttleProjectId],
  );

  return {
    shuttleCandidates,
    shuttleProjects,
    shuttleProjectId,
    federatedPeers,
    superagentTitle,
    handleShuttlePick,
    handleShuttlePickBatch,
    handleShuttlePickProject,
    handleShuttlePickProjectsBatch,
  };
}
