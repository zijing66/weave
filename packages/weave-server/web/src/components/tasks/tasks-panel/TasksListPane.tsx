import { useEffect, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { Harness } from '@weavecode/core/harness';
import {
  type AnswerPick,
  type MessagingCapability,
  type PendingQuestionEntry,
  type ProjectHarness,
  type SessionRow,
  type SessionWatchRow,
  type WatchOn,
} from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import type { ActionState } from '@/lib/feedback-core';
import type { AwaitGate } from '@/lib/await-gate';
import { useT } from '@/i18n/I18nProvider';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { useToast } from '@/components/Toast';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { SkeletonRows } from '@/components/ui/skeleton';
import { RefreshIconButton } from '@/components/RefreshIconButton';
import { Resizer } from '@/components/Resizer';
import { SessionList } from '../SessionList';
import type { SessionStatus } from '../session-status';
import { NewSessionControl } from './NewSessionControl';

/** 会话列表宽（px 绝对值记忆）：会话行是卡片不是文本流——窗口缩放时列表栏
 *  宽度不跟变。160–640 只是防拖没/拖飞的护栏（非旧钳制带复活，拖多少是多少）。 */
const LIST_DEFAULT_W = 288;
const LIST_MIN_W = 160;
const LIST_MAX_W = 640;

export function TasksListPane({
  isDesktop,
  projectId,
  harnesses,
  webMode,
  superagent = false,
  firstTurnHarnesses,
  sessionsRef,
  gate,
  fb,
  setSelectedId,
  setPaneOpen,
  sessions,
  visibleSessions,
  harnessFilter,
  setHarnessFilter,
  nameFilter,
  setNameFilter,
  statuses,
  selectedId,
  highlightId,
  onSelect,
  onRename,
  onDropDispatch,
  onOpenTerminal,
  openTerminalStateOf,
  onClosePane,
  closePaneStateOf,
  capabilities,
  inflightOf,
  failedOf,
  questionOf,
  onAnswer,
  answerStateOf,
  answerFor,
  onSetAnswerFor,
  watchOf,
  watchStateOf,
  onSubscribeWatch,
  onUnwatch,
  onDelete,
  deleteStateOf,
  archivedIds,
  archivedCount,
  onLoadArchived,
  refreshStatus,
}: {
  isDesktop: boolean;
  projectId: number;
  harnesses: ProjectHarness[];
  webMode: boolean;
  superagent?: boolean;
  firstTurnHarnesses: ReadonlySet<Harness>;
  sessionsRef: { current: SessionRow[] | null };
  gate: { current: AwaitGate };
  fb: ActionFeedback;
  setSelectedId: (sessionId: string | null) => void;
  setPaneOpen: (open: boolean) => void;
  sessions: SessionRow[] | null;
  visibleSessions: SessionRow[] | null;
  harnessFilter: Harness | '';
  setHarnessFilter: (value: Harness | '') => void;
  nameFilter: string;
  setNameFilter: (value: string) => void;
  statuses: Map<string, SessionStatus>;
  selectedId: string | null;
  highlightId: string | null;
  onSelect: (sessionId: string) => void;
  onRename: (sessionId: string, title: string) => void;
  onDropDispatch: (dispatchId: number, sessionId: string) => void;
  onOpenTerminal: (sessionId: string) => void;
  openTerminalStateOf: (sessionId: string) => ActionState;
  onClosePane: (sessionId: string) => void;
  closePaneStateOf: (sessionId: string) => ActionState;
  capabilities: ReadonlyMap<Harness, MessagingCapability> | null;
  inflightOf: (sessionId: string) => number;
  failedOf: (sessionId: string) => number;
  questionOf: (sessionId: string) => PendingQuestionEntry | undefined;
  onAnswer: (sessionId: string, answers: AnswerPick[]) => void;
  answerStateOf: (sessionId: string) => ActionState;
  answerFor: string | null;
  onSetAnswerFor: (sessionId: string | null) => void;
  watchOf: (sessionId: string) => SessionWatchRow | undefined;
  watchStateOf: (sessionId: string) => ActionState;
  onSubscribeWatch: (sessionId: string, on: WatchOn[], times: number | null) => void;
  onUnwatch: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  deleteStateOf: (sessionId: string) => ActionState;
  archivedIds: ReadonlySet<string>;
  archivedCount: number;
  onLoadArchived: () => Promise<void>;
  refreshStatus: () => Promise<string | null>;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const { show } = useToast();
  // 会话列表宽度：桌面可拖（px 绝对值记忆——卡片栏不随窗口缩放）
  const [listW, setListW] = useState<number>(() => {
    const v = Number(localStorage.getItem('weave:tasks-list'));
    return Number.isFinite(v) && v >= LIST_MIN_W && v <= LIST_MAX_W ? v : LIST_DEFAULT_W;
  });
  useEffect(() => localStorage.setItem('weave:tasks-list', String(listW)), [listW]);

  return (
    <>
      {/* 左栏：会话列表。<lg 独占全高（右栏收进全屏滑出层），桌面恒双栏、宽度可拖。 */}
      <aside
        style={isDesktop ? { width: listW } : undefined}
        className={
          isDesktop
            ? 'flex shrink-0 flex-col gap-2 overflow-y-auto border-r border-edge/[0.06] pr-3'
            : 'flex w-full min-h-0 flex-1 flex-col gap-2 overflow-y-auto'
        }
      >
        {/* 头行容器查询（.tasks-head 见 index.css）：侧栏可拖、容器窄 ≠ 视口窄。
            退场次序（用户裁决）= 按钮文字先退（图标+tooltip 兜底）→ 下拉收缩截断
            （文字不隐藏）→ 计数退场 → 刷新按钮恒居右不退场。名称搜索框窄容器
            （<420px）换到第二行独占整行，宽容器回到「新建会话」左侧同排。 */}
        <div className="tasks-head flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
          <h3 className="shrink-0 whitespace-nowrap text-sm font-semibold text-neutral-200">
            {t('tasks.listTitle')}
          </h3>
          <span className="new-session-count shrink-0 text-11 text-neutral-500">
            {visibleSessions === null ? t('hooks.loading') : String(visibleSessions.length)}
          </span>
          {/* 会话名称过滤：前端子串匹配，只过滤列表行与计数；选中态与右栏不受影响。 */}
          <div className="session-search relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-neutral-600" />
            <Input
              value={nameFilter}
              onChange={(e) => setNameFilter(e.target.value)}
              placeholder={t('tasks.sessionSearchPlaceholder')}
              className="w-full rounded border border-edge/[0.1] bg-neutral-950 py-1 pl-7 pr-6 text-11 text-neutral-100 focus:border-violet-500/40 focus:outline-none"
            />
            {nameFilter && (
              <button
                type="button"
                aria-label={t('tasks.fileClearSearch')}
                onClick={() => setNameFilter('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-neutral-600 hover:text-neutral-300"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <NewSessionControl
            projectId={projectId}
            harnesses={harnesses}
            webMode={webMode}
            superagent={superagent}
            isDesktop={isDesktop}
            firstTurnHarnesses={firstTurnHarnesses}
            sessionsRef={sessionsRef}
            gate={gate}
            fb={fb}
            setSelectedId={setSelectedId}
            setPaneOpen={setPaneOpen}
            clearNameFilter={() => setNameFilter('')}
          />
          {/* harness 筛选：只过滤列表行与计数；选中态与右栏不受影响。
              窄时收缩截断（文字不隐藏，用户裁决）；trigger 内部已 truncate。 */}
          <Combobox
            value={harnessFilter}
            onChange={(v) => setHarnessFilter(v as Harness | '')}
            title={t('tasks.harnessFilterAll')}
            placeholder={t('tasks.harnessFilterAll')}
            clearLabel={t('tasks.harnessFilterAll')}
            className="min-w-0 max-w-36 flex-1 rounded bg-neutral-900 px-1 py-0.5 text-10"
            options={harnesses.map((h) => ({ value: h.id, label: catalog.labelOf(h.id) }))}
          />
          <RefreshIconButton
            className="ml-auto"
            title={t('tasks.refresh')}
            onClick={async () => {
              const err = await refreshStatus();
              show(err ? 'error' : 'success', err ?? t('tasks.refreshed'));
            }}
          />
        </div>
        {/* 拉取失败走全局 toast（store 层弹、自动消失），不再常驻红条 */}
        {visibleSessions === null || sessions === null ? (
          // 首拉未回：会话行骨架（形状同真实行），比转圈更能顶住首屏
          <SkeletonRows rows={8} className="p-0" />
        ) : sessions.length === 0 ? (
          <p className="text-xs text-neutral-600">{t('tasks.emptySessions')}</p>
        ) : visibleSessions.length === 0 ? (
          <p className="text-xs text-neutral-600">{t('tasks.sessionSearchEmpty')}</p>
        ) : (
          <SessionList
            sessions={visibleSessions}
            statuses={statuses}
            superagent={superagent}
            selectedId={selectedId}
            highlightId={highlightId}
            onSelect={onSelect}
            onRename={onRename}
            onDropDispatch={onDropDispatch}
            onOpenTerminal={onOpenTerminal}
            openTerminalStateOf={openTerminalStateOf}
            onClosePane={onClosePane}
            closePaneStateOf={closePaneStateOf}
            capabilities={capabilities}
            inflightOf={inflightOf}
            failedOf={failedOf}
            questionOf={questionOf}
            onAnswer={onAnswer}
            answerStateOf={answerStateOf}
            answerFor={answerFor}
            onSetAnswerFor={onSetAnswerFor}
            watchOf={watchOf}
            watchStateOf={watchStateOf}
            onSubscribeWatch={onSubscribeWatch}
            onUnwatch={onUnwatch}
            onDelete={onDelete}
            deleteStateOf={deleteStateOf}
            archivedIds={archivedIds}
            archivedCount={archivedCount}
            onLoadArchived={onLoadArchived}
            webMode={webMode}
          />
        )}
      </aside>
      {isDesktop && (
        <Resizer
          onResize={(d) => setListW((w) => Math.min(LIST_MAX_W, Math.max(LIST_MIN_W, w + d)))}
          title={t('tasks.resizeList')}
        />
      )}
    </>
  );
}
