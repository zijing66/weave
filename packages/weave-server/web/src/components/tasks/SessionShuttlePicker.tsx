import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import type { ProjectRow, SessionRow } from '@/lib/api';
import type { FederatedPeerBucket } from './federation-buckets';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { PickerSearchInput } from '@/components/picker/PickerSearchInput';
import { isImeComposing, isTextInputTarget, useDocumentKeydown } from '@/components/picker/use-document-keydown';
import { useBackPop } from '@/lib/back-pop';
import { useUiMode } from '@/lib/ui-mode';
import type { SessionStatus } from './session-status';
import {
  buildShuttleGroups,
  filterShuttleSessions,
  refNameOf,
  shuttleVisibleProjects,
  type ShuttlePickedProject,
  type ShuttlePickedSession,
} from './session-shuttle-model';
import { ShuttleProjectList } from './shuttle-project-list';
import { ShuttleSessionList } from './shuttle-session-list';
import { ShuttlePickedBar } from './shuttle-picked-bar';
import { ShuttleFooter } from './shuttle-footer';
import { useSessionStatus } from './session-status-store';

export { shuttleVisibleProjects } from './session-shuttle-model';

/**
 * 会话穿梭选择器（`#` 触发，层级同文件选择器）：桌面左栏 = 项目、右栏 = 该项目
 * 下的会话（带终端状态图标与文案——与会话列表同一份状态机，`statuses` 由调用方
 * 从全局状态总线取）。键盘是主路径：**←→ 换层**（左＝回项目栏，右＝进会话栏）、
 * **↑↓ 栏内移动**、**Space 多选**（焦点栏当前行打勾；多选后 Enter = 整批落定）、
 * **Enter 落定**（项目行＝下钻，会话行＝选定）、Esc 先清搜索再关；可打印字符直接
 * 进搜索框——监听挂 document 捕获阶段，焦点落在哪儿都还能用键盘（FilePicker 同
 * 款）。搜索时跨全部项目平铺（每行带所属项目），清空即回层级模式。
 *
 * 项目引用（仅 superagent 会话给入口）：项目行的 checkbox = 把**整个项目**插成
 * 青色标注胶囊（`#p<id>「名」`，纯上下文标注——模型自己读项目文件）；Enter 仍是
 * 下钻进会话。其他项目的会话只选会话，项目行不摆 checkbox。
 *
 * **焦点栏高亮**：焦点行实底 + 左缘竖条（三像素 accent），非焦点栏淡底无竖条——
 * ←→ 在哪边一眼可辨（原先两栏只差一档底色，看不出焦点在哪边）。
 *
 * 移动端一屏一列（同 FilePicker）：项目列表 ⇄ 会话列表两屏下钻，头部返回箭头 +
 * 系统返回手势都归「回项目列表」，退无可退才关弹窗；触屏单击会话行直接落定。
 *
 * 内建仓库（RPG 角色仓/协调者仓，`hidden:true`）不进候选：项目行与会话行（层级
 * 桶与搜索平铺两路）都在渲染层滤——唯一判据 = shuttleVisibleProjects（纯函数）。
 */
export function SessionShuttlePicker({
  sessions,
  projects,
  statuses,
  currentProjectId,
  federatedPeers,
  onPick,
  onPickBatch,
  onPickProject,
  onPickProjectsBatch,
  superagentTitle,
  title,
  allowMultiPick = true,
  onClose,
}: {
  /** 候选会话（调用方已排除当前会话）。 */
  sessions: SessionRow[];
  projects: ProjectRow[];
  /** sessionId → 终端状态（全局状态总线的推导结果；缺 = 按「打开」处理）。 */
  statuses: ReadonlyMap<string, SessionStatus>;
  /** 默认选中的项目（当前会话所属）：打开即落在它的会话列表上。 */
  currentProjectId: number | null;
  /** 联邦对端账（peer 行 + 各自会话账；缺省/空 = 不出联邦分组）。 */
  federatedPeers?: ReadonlyArray<FederatedPeerBucket>;
  /** 落定目标：调用方插胶囊并关弹窗（多选时按 Enter 整批落定，顺序 = 选择序）。 */
  onPick: (sessionId: string, name: string) => void;
  onPickBatch?: (picked: ReadonlyArray<{ sessionId: string; name: string }>) => void;
  /** 引用整个项目（青色标注胶囊；缺席 = 不提供项目引用入口，含多选）。 */
  onPickProject?: (projectId: number, name: string) => void;
  onPickProjectsBatch?: (picked: ReadonlyArray<{ projectId: number; name: string }>) => void;
  /** 标题换 superagent 版（「引用项目/会话」）：项目引用的消费者是上帝/协调链。
   *  同时是**项目 checkbox 的总闸**——只有 superagent 会话能勾项目（其他项目的
   *  会话只选会话），看的是「发起引用的会话属谁」，不是项目行本身。 */
  superagentTitle?: boolean;
  /** 覆盖头部标题（如分享目标落地页）；缺省按 superagentTitle 取词条。 */
  title?: string;
  /** 关闭多选（分享目标落地页等单选场景）：不显示 checkbox，Space 不勾选。 */
  allowMultiPick?: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const isDesktop = useUiMode().layout === 'desktop';
  const {
    archivedIds,
    archivedByProject,
    loadArchived: loadGlobalArchived,
    archivedOpen,
    setArchivedOpen,
  } = useSessionStatus();
  /** 展开已收纳时拉取中（折叠头转圈）；与列表共用同一份全局账。 */
  const [archivedLoading, setArchivedLoading] = useState(false);
  const loadArchived = useCallback((): void => {
    setArchivedLoading(true);
    void loadGlobalArchived().finally(() => setArchivedLoading(false));
  }, [loadGlobalArchived]);
  const toggleArchived = (): void => {
    const next = !archivedOpen;
    setArchivedOpen(next);
    if (next) loadArchived();
  };
  useEffect(() => {
    if (archivedOpen) loadArchived();
    // 只认挂载那拍（记忆态）；之后展开由按钮触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 内建仓库（RPG 角色仓/协调者仓）不进候选：行集与会话分组都在渲染层滤（use-projects 注）。
  const visibleProjects = useMemo(() => shuttleVisibleProjects(projects), [projects]);
  const hiddenProjectIds = useMemo(
    () => new Set(projects.filter((p) => p.hidden).map((p) => p.id)),
    [projects],
  );
  const [query, setQuery] = useState('');
  /** 桌面两栏的焦点在哪一栏（窄屏没有「两栏焦点」，跟下钻的屏走——见 focusCol）。 */
  const [col, setCol] = useState<'projects' | 'sessions'>('sessions');
  const [sessIdx, setSessIdx] = useState(0);
  /** Space 勾选的会话（选择序保序）：多选后 Enter = 整批落定；单选路径不经过它。
   *  project 随行记（胶囊 tooltip 揭示所属项目——勾的行往往已滚出视野）。 */
  const [picked, setPicked] = useState<ShuttlePickedSession[]>([]);
  /** Space 勾选的项目（焦点在项目栏时同款多选；与会话账互斥——勾的项目不进会话账）。 */
  const [pickedProjects, setPickedProjects] = useState<ShuttlePickedProject[]>([]);
  /** 窄屏两屏下钻：项目列表 ⇄ 会话列表（同 FilePicker 的 list/preview）。 */
  const [screen, setScreen] = useState<'projects' | 'sessions'>('sessions');
  /** 焦点所在联邦 peer（左栏 peer 行选中态）；null = 焦点在普通项目分组。 */
  const [peerIdx, setPeerIdx] = useState<number | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // 打开那拍焦点钉在弹窗容器（tabIndex=-1，非输入控件不弹软键盘）——移动端
  // 打开选择器后焦点从宿主输入框漂进弹层时会残留软键盘，容器接住即收
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);
  const sessListRef = useRef<HTMLUListElement>(null);
  const projListRef = useRef<HTMLUListElement>(null);
  /** 键盘导航中：方向键按下后悬停不再抢高亮，直到鼠标真的动一下（FilePicker 同款）。 */
  const kbdNav = useRef(false);

  const projectName = useMemo(() => {
    const m = new Map<number, string>();
    for (const p of projects) m.set(p.id, p.name);
    return m;
  }, [projects]);

  const groups = useMemo(() => {
    const base = buildShuttleGroups({
      sessions,
      visibleProjects,
      hiddenProjectIds,
      projectName,
      noProjectLabel: t('tasks.sessionPickerNoProject'),
      archivedIds,
    });
    const present = new Set(base.map((g) => g.projectId));
    const extras = visibleProjects
      .filter((p) => !present.has(p.id) && (archivedByProject[String(p.id)] ?? 0) > 0)
      .map((p) => ({
        projectId: p.id,
        name: p.name,
        rows: [],
        superagent: p.superagent === true,
      }));
    return extras.length === 0 ? base : [...base, ...extras];
  }, [sessions, visibleProjects, hiddenProjectIds, projectName, t, archivedIds, archivedByProject]);

  // 打开那拍落在当前会话所属的项目上（惰性初始化：首算即定，之后不随数据刷新漂）
  const [projIdx, setProjIdx] = useState(() =>
    Math.max(0, groups.findIndex((g) => g.projectId === currentProjectId)),
  );

  const flat = useMemo(() => {
    const all = filterShuttleSessions(sessions, hiddenProjectIds, query);
    if (!all) return null;
    return archivedOpen ? all : all.filter((s) => !archivedIds.has(s.sessionId));
  }, [sessions, hiddenProjectIds, query, archivedOpen, archivedIds]);

  /** 焦点列：搜索态恒在会话栏；桌面由 ←→ 切，窄屏跟着下钻的屏走（两态合一，
   *  不用一个 effect 把 col 同步成 screen）。 */
  const focusCol: 'projects' | 'sessions' = flat ? 'sessions' : isDesktop ? col : screen;
  /** 窄屏两屏下钻（桌面两栏、搜索态平铺都不适用）。 */
  const drilldown = !isDesktop && !flat;

  /** 焦点项目的已收纳会话（打开面板与列表同一份账；展开才进右栏）。 */
  const focusedGroup = peerIdx == null && !flat ? groups[projIdx] : undefined;
  const focusedProjectId = focusedGroup?.projectId ?? null;
  const projectArchivedRows = useMemo(() => {
    if (peerIdx != null || flat || !focusedGroup) return [];
    return sessions
      .filter(
        (s) =>
          archivedIds.has(s.sessionId) && (s.projectId ?? null) === focusedProjectId,
      )
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
  }, [sessions, archivedIds, peerIdx, flat, focusedGroup, focusedProjectId]);
  const focusedArchivedCount =
    peerIdx == null && !flat && focusedGroup
      ? (archivedByProject[String(focusedGroup.projectId ?? '')] ?? 0)
      : 0;

  /** 右栏此刻的行集：搜索态 = 平铺结果；焦点在 peer = 对端会话；否则焦点项目的
   *  会话 + 已展开的已收纳行（键盘/勾选/落定共用同一索引空间）。 */
  const activeRows: Array<SessionRow | FederatedPeerBucket['sessions'][number]> =
    flat ?? (peerIdx != null ? (federatedPeers?.[peerIdx]?.sessions ?? []) : (focusedGroup?.rows ?? []));
  const rightRows: Array<SessionRow | FederatedPeerBucket['sessions'][number]> =
    focusedGroup && archivedOpen
      ? [...activeRows, ...projectArchivedRows]
      : activeRows;
  /** 右栏行是不是联邦行（两形行的取值字段同名：sessionId/title；状态图标对端恒灰点）。 */
  const rightIsPeer = peerIdx != null && !flat;
  const peerName = peerIdx != null ? (federatedPeers?.[peerIdx]?.peerName ?? null) : null;

  // 换项目 / 换 peer / 换搜索词：右栏高亮收回首条；行集缩短时高亮收回界内。
  // 勾选账不清：多选的意义就是跨项目挑多条（勾 A 项目的会话 → 切到 B 项目再勾
  // → Enter 整批落定），换焦点就清账正好把这个流程打断（2026-11-18 用户报障
  // 「勾选项切换聚焦后丢失」）；勾账按 sessionId/projectId 记，行看不见也只是
  // 账在、随时可取消，不构成幽灵选择。
  useEffect(() => {
    setSessIdx(0);
  }, [query, projIdx, peerIdx]);
  useEffect(() => {
    setSessIdx((i) => Math.min(i, Math.max(0, rightRows.length - 1)));
  }, [rightRows.length]);

  // 高亮项滚进视野：↑↓ 连滑会走出可视区（两栏各自滚各自的）
  useEffect(() => {
    projListRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [projIdx, groups]);
  useEffect(() => {
    sessListRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    // rightRows 每次渲染都是新数组，只认长度（内容变了高亮会被上面的 effect 收回 0）
  }, [sessIdx, rightRows.length]);

  /** ESC：搜索框有字先清字（一次退一层），没字才关弹窗。 */
  useDocumentKeydown((e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (query !== '') setQuery('');
    else onClose();
  });

  // 移动端返回键/侧滑：先归弹窗自己的层（会话屏回项目列表 → 清搜索），退无可退才关
  useBackPop(true, () => {
    if (drilldown && screen === 'sessions') {
      setScreen('projects');
      return true;
    }
    if (query !== '') {
      setQuery('');
      return true;
    }
    onClose();
    return true;
  });

  /** 方向键/回车的导航（document 捕获阶段，FilePicker 同款）。 */
  const onKeyDown = (e: KeyboardEvent): void => {
    if (isImeComposing(e)) return;
    // 焦点在「已收纳」折叠按钮上时，Enter/Space 归按钮自己（原生 click）
    if (
      (e.key === 'Enter' || e.key === ' ') &&
      e.target instanceof HTMLElement &&
      e.target.closest('[data-archived-toggle]')
    ) {
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      kbdNav.current = true;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      if (focusCol === 'projects') {
        // 联邦 peer 行在项目列表尾段：焦点越过普通项目组后进入 peer 段
        const peersLen = federatedPeers?.length ?? 0;
        if (peersLen > 0 && peerIdx == null && projIdx >= groups.length - 1 && step > 0) {
          setPeerIdx(0);
          return;
        }
        if (peerIdx != null) {
          const next = peerIdx + step;
          if (next < 0) {
            setPeerIdx(null);
            return;
          }
          setPeerIdx(Math.min(peersLen - 1, next));
          return;
        }
        setProjIdx((i) => Math.min(groups.length - 1, Math.max(0, i + step)));
      } else {
        setSessIdx((i) => Math.min(rightRows.length - 1, Math.max(0, i + step)));
      }
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (flat) {
        setQuery(''); // 搜索态 ← 清搜索回层级
        return;
      }
      // 窄屏两屏下钻：会话屏 ← 回项目屏（同返回手势）
      if (drilldown) {
        setScreen('projects');
        return;
      }
      setCol('projects');
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      // 项目行 → = 下钻：窄屏换屏，桌面换焦点栏
      if (drilldown && screen === 'projects') {
        setScreen('sessions');
        return;
      }
      if (!flat && col === 'projects') setCol('sessions');
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      // 项目行的 Enter = 下钻（与 → 同义）；会话行的 Enter 才是落定。
      // 多选有账 = 整批落定（顺序 = Space 勾选序），不管焦点在哪一行。
      if (focusCol === 'projects') {
        if (pickedProjects.length > 0 && onPickProjectsBatch) {
          onPickProjectsBatch(pickedProjects);
          return;
        }
        if (drilldown) setScreen('sessions');
        else setCol('sessions');
        return;
      }
      if (picked.length > 0 && onPickBatch) {
        onPickBatch(picked);
        return;
      }
      const hit = rightRows[sessIdx];
      if (!hit) return;
      // 联邦行落定 = peer 目标形（投递层一等公民）；普通行 = 本机 sessionId
      if (rightIsPeer && peerIdx != null) {
        onPick(`peer:${federatedPeers![peerIdx]!.peerName}/${hit.sessionId}`, refNameOf(hit as SessionRow));
      } else {
        onPick(hit.sessionId, refNameOf(hit as SessionRow));
      }
      return;
    }
    // Space = 焦点栏当前行打勾/取消（项目/会话同款多选）。搜索框里也勾（检索中
    // 空格勾选是主路径，检索词要空格就粘贴）；其他输入控件/按钮上的空格归它们自己。
    if (e.key === ' ') {
      if (!allowMultiPick) return;
      if (e.target instanceof HTMLElement && e.target.closest('button')) return;
      if (isTextInputTarget(e.target) && e.target !== searchRef.current) return;
      e.preventDefault();
      if (focusCol === 'projects') {
        if (!onPickProject || !superagentTitle) return;
        const g = groups[projIdx];
        const pid = g?.projectId;
        if (pid == null) return;
        const name = g!.name;
        setPickedProjects((prev) =>
          prev.some((p) => p.projectId === pid)
            ? prev.filter((p) => p.projectId !== pid)
            : [...prev, { projectId: pid, name }],
        );
        return;
      }
      if (!onPickBatch) return;
      const hit = rightRows[sessIdx];
      if (!hit) return;
      const name = refNameOf(hit as SessionRow);
      const project = rightIsPeer ? null : ((hit as SessionRow).projectId != null ? (projectName.get((hit as SessionRow).projectId!) ?? `#${(hit as SessionRow).projectId}`) : undefined);
      setPicked((prev) =>
        prev.some((p) => p.sessionId === hit.sessionId)
          ? prev.filter((p) => p.sessionId !== hit.sessionId)
          : [...prev, { sessionId: hit.sessionId, name, project: project ?? undefined }],
      );
      return;
    }
    // 可打印字符直接进搜索框：打开选择器直接敲就是了
    const inInput = isTextInputTarget(e.target);
    if (!inInput && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setQuery((q) => q + e.key);
      searchRef.current?.focus();
      setCol('sessions');
    }
  };

  useDocumentKeydown(onKeyDown);

  // 不自动聚焦搜索框（FilePicker 同款）：默认焦点在列表上，Space 才是勾选；
  // 可打印字符由导航监听转进搜索框，跟从搜索框里打一样。

  const togglePickedProject = (g: (typeof groups)[number], i: number): void => {
    setProjIdx(i);
    setCol('projects');
    const name = g.name;
    setPickedProjects((prev) =>
      prev.some((p) => p.projectId === g.projectId)
        ? prev.filter((p) => p.projectId !== g.projectId)
        : [...prev, { projectId: g.projectId!, name }],
    );
  };

  const togglePickedSession = (
    s: SessionRow | FederatedPeerBucket['sessions'][number],
    i: number,
  ): void => {
    setSessIdx(i);
    setCol('sessions');
    const name = refNameOf(s as SessionRow);
    const projectId = (s as SessionRow).projectId;
    const project = projectId != null ? (projectName.get(projectId) ?? `#${projectId}`) : undefined;
    setPicked((prev) =>
      prev.some((p) => p.sessionId === s.sessionId)
        ? prev.filter((p) => p.sessionId !== s.sessionId)
        : [...prev, { sessionId: s.sessionId, name, project }],
    );
  };

  return (
    <Overlay
      open
      onClose={onClose}
      zIndex={60}
      containerClassName="inset-0 flex items-center justify-center p-4 max-lg:p-0"
      className="contents"
      dismissible={false}
      closeOnBackdrop
    >
      {/* h-[70%] 不用 70dvh：根 zoom 下视口单位被二次放大（见 index.css #root 注）。
          tabIndex=-1：打开那拍把焦点钉在容器上（不是任何输入控件）——移动端
          不会因此弹软键盘；打字仍由 document 捕获监听转进搜索框（见 onKeyDown）。 */}
      <div
        tabIndex={-1}
        ref={panelRef}
        className="flex h-[70%] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-edge/[0.08] bg-neutral-900 shadow-mac outline-none max-lg:h-full max-lg:max-w-none max-lg:rounded-none"
      >
        {/* 头：标题 + 搜索。窄屏会话屏换「← 项目名」——箭头即回项目列表。 */}
        <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3 py-2">
          {drilldown && screen === 'sessions' && (
            <Tooltip label={t('tasks.fileBack')}>
              <button
                type="button"
                aria-label={t('tasks.fileBack')}
                onClick={() => setScreen('projects')}
                className="-ml-1 rounded p-1 text-neutral-400 hover:text-neutral-100"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
          <p className="min-w-0 flex-1 truncate text-xs font-medium text-neutral-200">
            {drilldown && screen === 'sessions'
              ? (groups[projIdx]?.name ?? title ?? t('tasks.sessionPickerTitle'))
              : (title ?? t(superagentTitle ? 'tasks.sessionPickerTitleSuper' : 'tasks.sessionPickerTitle'))}
          </p>
          <PickerSearchInput
            inputRef={searchRef}
            value={query}
            onChange={setQuery}
            placeholder={t('tasks.sessionPickerSearch')}
            className="w-56 shrink-0 max-lg:w-40"
            clearLabel={t('tasks.fileClearSearch')}
          />
          <Tooltip label={t('common.close')}>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={onClose}
              className="rounded p-1 text-neutral-500 hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </div>

        {/* 体：项目 | 会话（层级）；搜索态右栏独占（平铺结果，每行带所属项目）。
            窄屏一屏一列：项目列表 ⇄ 会话列表两屏下钻（同 FilePicker 的 list/preview）。 */}
        <div className="flex min-h-0 flex-1">
          {!flat && (isDesktop || screen === 'projects') && (
            <ShuttleProjectList
              listRef={projListRef}
              groups={groups}
              federatedPeers={federatedPeers}
              projIdx={projIdx}
              peerIdx={peerIdx}
              focusCol={focusCol}
              isDesktop={isDesktop}
              pickedProjects={pickedProjects}
              superagentTitle={superagentTitle}
              canPickProject={!!onPickProject}
              onMouseMove={() => {
                kbdNav.current = false;
              }}
              onHoverProject={(i) => {
                if (!kbdNav.current) {
                  setProjIdx(i);
                  setCol('projects');
                }
              }}
              onPickProject={(i) => {
                setProjIdx(i);
                setCol('projects');
                // 窄屏点项目行 = 下钻进该项目的会话列表（同文件选择器进目录）
                if (!isDesktop) setScreen('sessions');
              }}
              onDoublePickProject={(i) => {
                setProjIdx(i);
                setCol('sessions');
                if (!isDesktop) setScreen('sessions');
              }}
              onHoverPeer={(pi) => {
                if (!kbdNav.current) {
                  setPeerIdx(pi);
                  setCol('projects');
                }
              }}
              onPickPeer={(pi) => {
                setPeerIdx(pi);
                setCol('projects');
                if (!isDesktop) setScreen('sessions');
              }}
              onToggleProjectPicked={togglePickedProject}
            />
          )}
          <ShuttleSessionList
            listRef={sessListRef}
            rows={rightRows}
            rightIsPeer={rightIsPeer}
            peerName={peerName}
            flat={flat}
            sessIdx={sessIdx}
            focusCol={focusCol}
            drilldown={drilldown}
            screen={screen}
            statuses={statuses}
            projectName={projectName}
            picked={picked}
            allowMultiPick={allowMultiPick}
            activeCount={activeRows.length}
            archivedCount={focusedArchivedCount}
            archivedOpen={archivedOpen}
            archivedLoading={archivedLoading}
            onToggleArchived={!flat && !rightIsPeer ? toggleArchived : undefined}
            onMouseMove={() => {
              kbdNav.current = false;
            }}
            onHover={(i) => {
              if (!kbdNav.current) {
                setSessIdx(i);
                setCol('sessions');
              }
            }}
            onClickRow={(i, pick) => {
              setSessIdx(i);
              setCol('sessions');
              // 触屏没有可靠的双击，会话也没有预览步骤：单击直接落定
              if (!isDesktop) pick();
            }}
            onPick={onPick}
            onTogglePicked={togglePickedSession}
          />
        </div>

        <ShuttlePickedBar
          pickedProjects={pickedProjects}
          picked={picked}
          onRemoveProject={(projectId) =>
            setPickedProjects((prev) => prev.filter((q) => q.projectId !== projectId))
          }
          onRemoveSession={(sessionId) =>
            setPicked((prev) => prev.filter((q) => q.sessionId !== sessionId))
          }
        />

        <ShuttleFooter
          rightCount={rightRows.length}
          pickedProjectsCount={pickedProjects.length}
          pickedCount={picked.length}
          allowMultiPick={allowMultiPick}
          onConfirm={() => {
            if (pickedProjects.length > 0) onPickProjectsBatch?.(pickedProjects);
            else if (picked.length > 0 && onPickBatch) onPickBatch(picked);
          }}
        />
      </div>
    </Overlay>
  );
}
