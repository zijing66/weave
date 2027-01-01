import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { Plus } from 'lucide-react';
import type { Harness } from '@weavecode/core/harness';
import type { ProjectHarness, SessionRow } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import type { AwaitGate } from '@/lib/await-gate';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { HarnessPicker } from '../HarnessPicker';
import { useNewSession } from './use-new-session';

export function NewSessionControl({
  projectId,
  harnesses,
  webMode,
  superagent = false,
  isDesktop,
  firstTurnHarnesses,
  sessionsRef,
  gate,
  fb,
  setSelectedId,
  setPaneOpen,
  clearNameFilter,
}: {
  projectId: number;
  harnesses: ProjectHarness[];
  webMode: boolean;
  superagent?: boolean;
  isDesktop: boolean;
  firstTurnHarnesses: ReadonlySet<Harness>;
  sessionsRef: { current: SessionRow[] | null };
  gate: { current: AwaitGate };
  fb: ActionFeedback;
  setSelectedId: (sessionId: string | null) => void;
  setPaneOpen: (open: boolean) => void;
  clearNameFilter: () => void;
}) {
  const t = useT();
  /** worktree 隔离（B5 最小切片）：弹层里的开关态，面板重开不丢；下一次起会话生效。 */
  const [worktreeNewSession, setWorktreeNewSession] = useState(false);
  /** headless（B4 Agent Runtime）：起在 Runtime Host、不开外部终端窗，Web 终端交互。 */
  const [headlessNewSession, setHeadlessNewSession] = useState(false);
  const [primaryProjectId, setPrimaryProjectId] = useState<number | null>(null);
  const projectsQuery = useQuery({ ...PROJECTS_QUERY, enabled: superagent });
  const primaryProjects = useMemo(
    () =>
      (projectsQuery.data ?? [])
        .filter((p) => !p.superagent && !p.archivedAt && !p.hidden)
        .map((p) => ({ id: p.id, name: p.name, path: p.path })),
    [projectsQuery.data],
  );
  /** 起会话的 harness 弹层（锚在按钮下方，同项目列表的终端弹层口径）：项目选中的
   *  harness **全列**，起不了的置灰并在行内说明——只有一个也照样展开，选哪个恒由用户点。 */
  const [harnessPicker, setHarnessPicker] = useState<{ anchor: HTMLElement } | null>(null);
  const { runNewSession, newSessionBusy } = useNewSession({
    projectId,
    webMode,
    superagent,
    isDesktop,
    firstTurnHarnesses,
    sessionsRef,
    gate,
    fb,
    setSelectedId,
    setPaneOpen,
    clearNameFilter,
  });
  const canNewSession = harnesses.length > 0;
  const onNewSession = (anchor: HTMLElement): void => {
    setHarnessPicker((cur) => (cur ? null : { anchor }));
  };

  return (
    <>
      {/* 新建会话：不依赖已开终端——落点由终端后端自决（复用本项目的 pane
          分屏，没有就新开一个；连实例都没开时服务端报因，前端 toast 转达）。
          弹层恒列本项目选中的全部 harness（起不了的置灰并在行里说明原因），
          所以只有「一个 harness 都没接入」才置灰。 */}
      <Tooltip
        label={
          newSessionBusy
            ? t('tasks.newSessionStarting')
            : harnesses.length === 0
              ? t('tasks.newSessionNoHarness')
              : t('tasks.newSessionTip')
        }
        side="top"
      >
        <button
          type="button"
          disabled={!canNewSession || newSessionBusy}
          onClick={(e) => onNewSession(e.currentTarget)}
          className={cn(
            'mr-1 inline-flex min-w-0 items-center gap-1 whitespace-nowrap rounded-md border border-edge/[0.1] bg-neutral-900/90 px-2 py-0.5 text-11 transition-colors',
            !canNewSession
              ? 'cursor-not-allowed text-neutral-600'
              : 'text-neutral-200 hover:bg-neutral-800',
            newSessionBusy && 'cursor-progress opacity-70 hover:bg-neutral-900/90',
          )}
        >
          <FeedbackIcon
            state={fb.stateOf(`newSession:${projectId}`)}
            className="h-3 w-3 shrink-0"
            icon={<Plus className="h-3 w-3" />}
          />
          {/* 容器 <180px 按钮文字退场（图标恒在，tooltip 有全称）；宽时恢复 */}
          <span className="new-session-label min-w-0">{t('tasks.newSession')}</span>
        </button>
      </Tooltip>
      {/* 新建会话的 harness 选择（项目选中几个就列几个，起不了的置灰）：按钮下方的卡片弹层 */}
      {harnessPicker && (
        <HarnessPicker
          harnesses={harnesses}
          anchor={harnessPicker.anchor}
          worktree={worktreeNewSession}
          onWorktreeChange={setWorktreeNewSession}
          headless={headlessNewSession}
          onHeadlessChange={setHeadlessNewSession}
          headlessImplied={webMode}
          primaryProject={
            superagent
              ? {
                  value: primaryProjectId,
                  onChange: setPrimaryProjectId,
                  projects: primaryProjects,
                }
              : undefined
          }
          onPick={(harness) => {
            setHarnessPicker(null);
            runNewSession(harness, {
              worktree: worktreeNewSession,
              headless: headlessNewSession,
              primaryProjectId,
            });
            setPrimaryProjectId(null);
          }}
          onClose={() => setHarnessPicker(null)}
        />
      )}
    </>
  );
}
