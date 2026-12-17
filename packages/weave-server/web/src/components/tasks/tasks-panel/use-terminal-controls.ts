import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type SessionRow, type TerminalTarget } from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { createAwaitGate } from '@/lib/await-gate';
import { subscribeHook } from '@/lib/sse';
import { harnessUiOf } from '@/lib/harness-meta';
import { sessionLabel } from '@/lib/hook-payload';
import type { PopupWindowRecord } from '@/components/popup/core/types';
import { focusPopupRecord } from '@/components/popup/core/open';
import { openTerminalStateOf as openTerminalButtonState, webTerminalAvailabilityOf } from '../conv-model';
import { openPane } from '../term-panes/term-pane-store';
import { findTerminalPopupWindow } from '../term-panes/pane-transfer';

/** 开终端「等转绿」上限：宿主启动即写存活注册表、通常 1–3s 内转绿；超过这个
 *  时限还没登记（进程当场退出之类）就放行——按钮不能永久卡在 loading 里点不动。 */
const OPEN_TERMINAL_ALIVE_MS = 30_000;

export function useTerminalControls({
  projectId,
  sessions,
  sessionsRef,
  startupEntries,
  projectSessions,
  webMode,
  fb,
  refreshStatus,
  focusOnMobile,
  popupWindows,
}: {
  projectId: number;
  sessions: SessionRow[] | null;
  sessionsRef: { current: SessionRow[] | null };
  startupEntries: readonly SessionRow[];
  projectSessions: SessionRow[] | null;
  webMode: boolean;
  fb: ActionFeedback;
  refreshStatus: () => Promise<string | null>;
  focusOnMobile: (sessionId: string) => void;
  popupWindows: PopupWindowRecord[];
}) {
  const t = useT();
  const { show } = useToast();

  /** 服务端正在为它拉起终端的会话（`message.opening` 帧 = 投递前对判死目标走
   *  `ensureOpen`，最长 15s）：会话行的终端按钮这期间必须转圈并禁用，否则再点一次
   *  会 spawn 第二个 resume 抢同一会话。失败不收绿也要收圈，故挂兜底超时。 */
  const [openingIds, setOpeningIds] = useState<ReadonlySet<string>>(() => new Set());
  const openingTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const clearOpening = useCallback((sessionId: string): void => {
    const timer = openingTimers.current[sessionId];
    if (timer) {
      clearTimeout(timer);
      delete openingTimers.current[sessionId];
    }
    setOpeningIds((prev) => {
      if (!prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.delete(sessionId);
      return next;
    });
  }, []);
  useEffect(
    () =>
      subscribeHook(
        (frame) => {
          if (frame.kind !== 'message.opening') return;
          const ids = (frame.targets ?? []).filter(
            (id) => sessionsRef.current?.find((s) => s.sessionId === id)?.pidAlive !== true,
          );
          if (ids.length === 0) return;
          setOpeningIds((prev) => new Set([...prev, ...ids]));
          for (const id of ids) {
            const existing = openingTimers.current[id];
            if (existing) clearTimeout(existing);
            openingTimers.current[id] = setTimeout(
              () => clearOpening(id),
              OPEN_TERMINAL_ALIVE_MS,
            );
          }
        },
        ['message.opening'],
      ),
    [clearOpening],
  );

  /** 「等已进入」的闸：会话行一变就 poke 一次——开终端与新建会话两个按钮的
   *  loading 都挂到命中（或超时）为止，不轮询。行转绿即摘掉服务端的拉起态。 */
  const gate = useRef(createAwaitGate(OPEN_TERMINAL_ALIVE_MS));
  useEffect(() => {
    gate.current.poke();
    for (const s of sessions ?? []) {
      if (s.pidAlive) clearOpening(s.sessionId);
    }
  }, [sessions, clearOpening]);
  useEffect(() => () => gate.current.releaseAll(), []);
  useEffect(
    () => () => {
      for (const timer of Object.values(openingTimers.current)) clearTimeout(timer);
    },
    [],
  );

  /** 等该会话的宿主进程转绿（或超时）：开终端按钮的 loading 一直挂到这时为止
   *  ——「已 spawn、绿还没到」的空窗里，多点是再起一个恢复进程抢同一会话。
   *  转绿判据（以及判不动时的超时放行）都在这里收口。 */
  const waitTerminalAlive = useCallback(
    (sessionId: string): Promise<void> =>
      gate.current.wait(
        `alive:${sessionId}`,
        () => sessionsRef.current?.some((s) => s.sessionId === sessionId && s.pidAlive) === true,
      ),
    [],
  );

  /** 等该会话的进程熄灭（或超时）：关 pane 按钮的 loading 挂到这时为止——
   *  「已关、图标还没暗」的空窗里按钮还在转圈，点不动也不会重复关。
   *  未建档实例退出后整行退场，没有「已熄灭的行」可等：该 id 没有活着的行即算熄灭。 */
  const waitTerminalClosed = useCallback(
    (sessionId: string): Promise<void> =>
      gate.current.wait(
        `closed:${sessionId}`,
        () => sessionsRef.current?.some((s) => s.sessionId === sessionId && s.pidAlive) !== true,
      ),
    [],
  );

  /** 等该会话在 Runtime Host 里的实例完成绑定（按钮转绿）——headless 起来后
   *  会话行要等首条 hook 事件才带 webInstanceId。 */
  const waitWebInstance = useCallback(
    (sessionId: string): Promise<void> =>
      gate.current.wait(
        `webinst:${sessionId}`,
        () =>
          sessionsRef.current?.some((s) => s.sessionId === sessionId && !!s.webInstanceId) === true,
      ),
    [],
  );

  /** 多终端选择弹窗（项目开着多个终端时才现形）。 */
  const [terminalPicker, setTerminalPicker] = useState<{
    sessionId: string;
    targets: TerminalTarget[];
  } | null>(null);
  const openTerminalStateOf = useCallback(
    (sessionId: string) =>
      openTerminalButtonState(fb.stateOf(`openTerm:${sessionId}`), openingIds.has(sessionId)),
    [fb, openingIds],
  );

  /** 进 Web 终端视图：已有同实例终端弹窗 → 聚焦/重开；会话弹窗内已有该终端覆盖视图
   *  → 聚焦会话弹窗；否则在主窗 panel 打开（满/跨窗重复 toast）。 */
  const showWebTerminal = useCallback(
    (sessionId: string, instanceId: string, label: string): void => {
      const terminalRecord = findTerminalPopupWindow(instanceId);
      if (terminalRecord) {
        focusPopupRecord(terminalRecord, `terminal:${instanceId}`);
        return;
      }
      const convRecord = popupWindows.find(
        (record) =>
          record.kind === 'conversation' &&
          record.state !== 'closing' &&
          Object.values(record.panes).some(
            (pane) =>
              pane.kind === 'conversation' &&
              pane.sessionId === sessionId &&
              pane.internalTerminal?.instanceId === instanceId,
          ),
      );
      if (convRecord) {
        focusPopupRecord(convRecord, `conversation:${sessionId}`);
        return;
      }
      const res = openPane({ instanceId, label, slot: 'panel', sessionId, projectId });
      if (!res.ok && res.reason === 'limit') show('error', t('tasks.paneLimit'));
      if (!res.ok && res.reason === 'other-window') show('error', t('tasks.paneOtherWindow'));
      focusOnMobile(sessionId);
    },
    [popupWindows, projectId, focusOnMobile, show, t],
  );

  /** 在默认终端打开会话：服务端 detached spawn（宿主 resume 进程），
      独立进程不随 daemon 退出。fb 键按会话隔离——loading 在途吞连点（防重复
      spawn），成功无 toast（窗口弹出即反馈），失败 toast。
      `target` = 多终端弹窗选定的附加目标（缺省由服务端自动选落点）。
      **loading 一直挂到图标转绿**：开完先补一次会话行刷新（绿尽早到），再到
      pidAlive 为止（liveness push 补丁、超时兜底）——绿即已开（按钮同时被
      pidAlive 禁用），中间那段空窗里按钮还在转圈、点不动，不会多起一个宿主进程
      抢同一会话。 */
  const runOpenTerminal = useCallback(
    (sessionId: string, target?: string): void => {
      void fb.run(
        `openTerm:${sessionId}`,
        async () => {
          const row = sessionsRef.current?.find((s) => s.sessionId === sessionId);
          const label = row?.harness ? harnessUiOf(row.harness).label : sessionId;
          // 有活实例（Web 终端 preset 下的会话就在 Runtime Host 里）→ 直接进 TUI。
          if (row?.webInstanceId) {
            showWebTerminal(sessionId, row.webInstanceId, label);
            return;
          }
          // 其他 preset 下也可能有 headless 实例（弹层里勾过）：先接上，别另起进程抢会话。
          const pid = row?.projectId;
          if (pid != null) {
            const inst = (await api.listAgentInstances(pid)).find(
              (i) => i.harnessSessionId === sessionId && (i.status === 'running' || i.status === 'starting'),
            );
            if (inst) {
              showWebTerminal(sessionId, inst.id, harnessUiOf(inst.harness as Harness).label);
              return;
            }
          }
          // 没实例：走唯一入口开会话（宿主形态归终端后端）。headless 起来后停在
          // 对话面——按钮转绿，再点一下才进 TUI（用户口径）。<lg 时对话面在滑出
          // 层里，得选中并展开才看得见（同 showWebTerminal 的移动端口径）。
          const opened = await api.openSessionTerminal(sessionId, target);
          await refreshStatus();
          if (opened.instanceId) {
            await waitWebInstance(sessionId);
            focusOnMobile(sessionId);
            return;
          }
          await waitTerminalAlive(sessionId);
        },
        { fail: (e) => t('errors.openFailed', { error: errorText(e) }) },
      );
    },
    [fb, t, refreshStatus, waitTerminalAlive, waitWebInstance, showWebTerminal, focusOnMobile],
  );

  /** 点终端按钮：现拉可附加目标（实时枚举，不复用角标轮询数据）——
   *  多个**放得下**的 → 弹窗选（满的照列但置灰，看得见原因）；0/1 个 → 直接开
   *  （自动落点自己挑放得下的 tab，全满就新开终端；拉不到列表也不阻塞打开）。 */
  const onOpenTerminal = useCallback(
    (sessionId: string): void => {
      // Web 终端没有「项目终端窗口」可选：直接走实例 attach（无实例由
      // runOpenTerminal 如实报因，按钮本身也已置灰）。
      if (webMode) {
        runOpenTerminal(sessionId);
        return;
      }
      const projectId = sessions?.find((s) => s.sessionId === sessionId)?.projectId ?? null;
      if (projectId == null) {
        runOpenTerminal(sessionId);
        return;
      }
      // 快路：会话已有屏幕定位（全局总线 terminalTopology 帧的会话→可见屏幕）
      // = 该项目必然有开着的终端，直接开（自动落点后端自己挑放得下的 tab）——
      // 省掉点击路径上的实时枚举（spawn wezterm cli ~1s）。无定位才现拉候选判断。
      const row = sessions?.find((s) => s.sessionId === sessionId);
      if (row?.terminal) {
        runOpenTerminal(sessionId);
        return;
      }
      api
        .listProjectTerminals(projectId)
        .then((targets) => {
          if (targets.filter((target) => !target.full).length > 1) {
            setTerminalPicker({ sessionId, targets });
          } else {
            runOpenTerminal(sessionId);
          }
        })
        .catch(() => runOpenTerminal(sessionId));
    },
    [sessions, runOpenTerminal, webMode],
  );

  /** 对话头部的终端入口：只认「活着的 Web 终端」（avail === live）——正跑在外部
      终端（busy）或已停（resume/gone）的会话不摆这枚按钮，按钮状态与会话当前
      的活 TUI 一致；恢复入口在会话列表卡片的终端按钮上（不受此影响）。 */
  const webTerminalEntry = (
    sessionId: string,
  ): { available: boolean; reason?: 'busy' | 'gone'; onOpen: () => void } | null => {
    // 启动条目（未绑实例）恒 live——实例就是终端本体，直接进 TUI。
    const startup = startupEntries.find((s) => s.sessionId === sessionId);
    if (startup) {
      return {
        available: true,
        onOpen: () => showWebTerminal(sessionId, sessionId, harnessUiOf(startup.harness as Harness).label),
      };
    }
    const row = projectSessions?.find((x) => x.sessionId === sessionId);
    if (!row?.webInstanceId) return null;
    const avail = webTerminalAvailabilityOf(row);
    if (avail !== 'live') return null;
    return {
      available: true,
      onOpen: () => runOpenTerminal(sessionId),
    };
  };

  /** 关 pane（退出会话）：先弹应用内确认（closePaneTarget）——一键杀宿主的键，
      误触代价太大，红按钮 + 二次确认都为它设。确认后走 runClosePane。 */
  const [closePaneTarget, setClosePaneTarget] = useState<{ sessionId: string; label: string } | null>(null);
  const handleClosePane = useCallback(
    (sessionId: string) => {
      const row = sessions?.find((s) => s.sessionId === sessionId);
      const label = row ? sessionLabel(row.title, row.sessionId) : sessionId.slice(0, 8);
      setClosePaneTarget({ sessionId, label });
    },
    [sessions],
  );

  /** 关掉会话所在的 pane（退出会话）：宿主随 pane 一起退出，会话行与它的对话
      照常保留（那是历史），之后仍可 --resume 接回。fb 键按会话隔离，loading 挂到
      图标熄灭为止（同开终端口径——「已关、绿还没暗」的空窗里按钮转圈点不动）。
      失败 toast 带服务端中文修法（找不到 pane / 该终端没这个通道都不静默）。 */
  const runClosePane = useCallback(
    (sessionId: string): void => {
      void fb.run(
        `closePane:${sessionId}`,
        async () => {
          await api.closeSessionPane(sessionId);
          await refreshStatus();
          await waitTerminalClosed(sessionId);
          show('success', t('toast.sessionPaneClosed'));
        },
        { fail: (e) => t('tasks.closePaneFailed', { error: errorText(e) }) },
      );
    },
    [fb, t, refreshStatus, waitTerminalClosed],
  );
  const closePaneStateOf = useCallback(
    (sessionId: string) => fb.stateOf(`closePane:${sessionId}`),
    [fb],
  );

  return {
    gate,
    terminalPicker,
    setTerminalPicker,
    openTerminalStateOf,
    onOpenTerminal,
    webTerminalEntry,
    runOpenTerminal,
    closePaneTarget,
    setClosePaneTarget,
    handleClosePane,
    runClosePane,
    closePaneStateOf,
  };
}
