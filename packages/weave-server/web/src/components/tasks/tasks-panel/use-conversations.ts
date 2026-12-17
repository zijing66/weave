import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Harness } from '@weavecode/core/harness';
import type { MessagingCapability, SessionRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { sessionLabel } from '@/lib/hook-payload';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { popupSync } from '@/components/popup/core/sync';
import { makePaneId, openPopupPane } from '@/components/popup/core/open';
import { reclaimPopupPane, takePopupReclaim, usePopupWindows } from '@/components/popup/core/records';
import { openPane } from '../term-panes/term-pane-store';
import { sweepConvCacheOrphans } from '../conv-anchor-cleanup';
import { useSessionStatus } from '../session-status-store';

/** 一扇已挂载的对话：切走只藏不卸，草稿与已选图片都还在。 */
export type ConvTarget = {
  sessionId: string;
  projectId: number;
  label: string;
  capability: MessagingCapability;
};

export type PoppedConv = { windowId: string; paneId: string; label: string };
export type PoppedConvs = Record<string, PoppedConv>;

export function useConversations({
  projectId,
  projectLabel,
  selectedId,
  selectedHarness,
  promotedId,
  startupEntries,
  projectSessions,
  sessionsRef,
  capabilityMap,
  clearSelection,
  allSessions,
}: {
  projectId: number;
  projectLabel: string;
  selectedId: string | null;
  selectedHarness: Harness | null | undefined;
  promotedId: string | null;
  startupEntries: readonly SessionRow[];
  projectSessions: SessionRow[] | null;
  sessionsRef: { current: SessionRow[] | null };
  capabilityMap: ReadonlyMap<Harness, MessagingCapability>;
  clearSelection: () => void;
  allSessions: SessionRow[] | null;
}) {
  const t = useT();
  const catalog = useHarnessCatalog();
  const { show } = useToast();
  const { refreshSession } = useSessionStatus();

  /** 已挂载的对话：选中哪个会话就挂哪个（能力矩阵按 harness 解不出能力的不挂，
   *  右栏留在事件链）。挂上就不再卸——切走只是藏起来，草稿与已选图片都还在。
   *  起手即有身份的 harness 在绑定落地前不挂（行还不在 sessions 里，解不出 harness）
   *  ——右栏不出 wvi-* 窗口（2026-12-10 用户裁决），真行进列表后由 selectedHarness
   *  触发补挂。卡片要等首条消息的 harness 例外：启动条目自带 harness，选中即挂
   *  （发送链在服务端经 unboundInstanceOf 认实例 id），对话随条目退场卸载。 */
  const [convs, setConvs] = useState<ReadonlyMap<string, ConvTarget>>(new Map());
  /** 挂在启动条目上的对话（键 = 实例 id）：条目退场时要一并卸——其余对话只增不删。 */
  const startupConvIds = useRef<Set<string>>(new Set());
  /** 已按需补过重字段的会话（打开会话时拉一次单行全量）。 */
  const heavyLoaded = useRef<Set<string>>(new Set());
  const openConv = useCallback(
    (sessionId: string): void => {
      // 现读影子，不把 sessions 放进依赖：否则每条 SSE 事件都换一次身份，
      // 关掉的对话会被下一次列表刷新自动重挂回来。
      const row = sessionsRef.current?.find((s) => s.sessionId === sessionId);
      const capability = row?.harness ? capabilityMap.get(row.harness) : undefined;
      if (!capability) return;
      if (row?.placeholder === true) startupConvIds.current.add(sessionId);
      if (!heavyLoaded.current.has(sessionId)) {
        heavyLoaded.current.add(sessionId);
        void refreshSession(sessionId);
      }
      setConvs((prev) => {
        if (prev.has(sessionId)) return prev;
        const next = new Map(prev);
        next.set(sessionId, {
          sessionId,
          projectId: row?.projectId ?? projectId,
          label: sessionLabel(row?.title ?? null, sessionId),
          capability,
        });
        return next;
      });
    },
    [capabilityMap, projectId, sessionsRef, refreshSession],
  );
  useEffect(() => {
    if (selectedId) openConv(selectedId);
    // 行后到（补拉收纳区 / 行补丁）也要补挂一次：openConv 已挂载时恒早退
  }, [selectedId, openConv, selectedHarness]);
  /** 启动条目退场（实例在首条消息前退出，或真行落地接替）：它名下的对话卸掉。
   *  选中还停在它上面、又没有真行接替 = 实例退出了，选中态随之退场（回落默认
   *  选中），不给已经不在的实例留一扇对话。 */
  useEffect(() => {
    if (startupConvIds.current.size === 0) return;
    const alive = new Set(startupEntries.map((s) => s.sessionId));
    let deselect = false;
    for (const id of startupConvIds.current) {
      if (alive.has(id)) continue;
      startupConvIds.current.delete(id);
      setConvs((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      if (selectedId === id && promotedId === null) deselect = true;
    }
    if (!deselect) return;
    clearSelection();
  }, [startupEntries, selectedId, promotedId, clearSelection]);

  // 跨窗通道主窗恒起：paneSync.start 只在 TerminalPanes 挂载时跑过——纯对话弹出
  // （右栏占位条、无 panel pane）时 channel 是 null，「聚焦窗口」的 flashPane
  // 静默不发，弹出窗收不到闪烁认领（window.focus 也到不了）。
  useEffect(() => popupSync.start(), []);

  /** 对话弹出（分屏第三批）：弹到独立框架页（独立路由 /pane-frame，不加载
   *  dashboard）；一个框架页 = 一个项目（同项目会话都贴进这一页，wezterm 贴
   *  pane 同款，≤6）。右栏原位置留占位条 + 切回；占位状态直接从 storage 记录
   *  派生：持窗关闭（记录被删）或切回（returning → 记录删除）后自动恢复对话
   *  显示，同一对话不会双挂。 */
  const popupWindows = usePopupWindows();
  const poppedConvs = useMemo(() => {
    const map: PoppedConvs = {};
    for (const record of popupWindows) {
      if (record.kind !== 'conversation' || record.state === 'closing') continue;
      for (const pane of Object.values(record.panes)) {
        if (pane.kind === 'conversation') {
          map[pane.sessionId] = { windowId: record.windowId, paneId: pane.paneId, label: pane.label };
        }
      }
    }
    return map;
  }, [popupWindows]);
  const popoutConversation = useCallback(
    (sessionId: string): void => {
      const conv = convs.get(sessionId);
      if (!conv || poppedConvs[sessionId]) return;
      void openPopupPane(
        'conversation',
        {
          paneId: makePaneId('conversation'),
          kind: 'conversation',
          sessionId,
          label: conv.label,
          projectId: conv.projectId,
          projectLabel,
        },
        { viewport: { w: 900, h: 720 } },
      ).then((res) => {
        if (!res.ok && res.reason === 'blocked') show('error', t('preview.popoutBlocked'));
        else if (!res.ok && res.reason === 'limit') show('error', t('tasks.paneLimit'));
      });
    },
    [convs, poppedConvs, projectLabel, show, t],
  );
  const reclaimConversation = useCallback(
    (sessionId: string): void => {
      const popped = poppedConvs[sessionId];
      if (!popped) return;
      const record = popupWindows.find((r) => r.windowId === popped.windowId);
      const pane = record?.panes[popped.paneId];
      const inst = pane?.kind === 'conversation' ? pane.internalTerminal?.instanceId : undefined;
      try {
        const carryKey = `weave:pane-term-carry:${sessionId}`;
        if (inst) localStorage.setItem(carryKey, inst);
        else localStorage.removeItem(carryKey);
      } catch {
        /* ignore */
      }
      reclaimPopupPane(popped.windowId, popped.paneId);
    },
    [poppedConvs, popupWindows],
  );
  // 切回才消费 carry（显式关闭/普通关窗不自动接回）。
  const carriedConvs = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const sid of Object.keys(poppedConvs)) carriedConvs.current.add(sid);
    for (const sid of [...carriedConvs.current]) {
      if (poppedConvs[sid]) continue;
      carriedConvs.current.delete(sid);
      if (!takePopupReclaim(`conversation:${sid}`)) continue;
      try {
        const inst = localStorage.getItem(`weave:pane-term-carry:${sid}`);
        if (inst) {
          localStorage.removeItem(`weave:pane-term-carry:${sid}`);
          const row = projectSessions?.find((s) => s.sessionId === sid);
          if (row?.webInstanceId === inst) {
            const res = openPane({ instanceId: inst, label: row.harness ? catalog.labelOf(row.harness) : sid, slot: 'panel', sessionId: sid, projectId }, { reclaim: true });
            if (!res.ok && res.reason === 'limit') show('error', t('tasks.paneLimit'));
          }
        }
      } catch {
        // storage 不可用：跳过接回（终端按钮还在，用户手动点）
      }
    }
  }, [poppedConvs, projectSessions, show, t, catalog]);

  // 打开项目时顺手清对话缓存的孤儿（会话已被 sweeper 清掉的，conv 缓存只剩
  // TTL 兜底、anchor 更是只写不删）：按服务端现存会话清单对账（用户裁决 2026-11-20）。
  useEffect(() => {
    if (allSessions === null) return;
    sweepConvCacheOrphans(new Set(allSessions.map((s) => s.sessionId)));
  }, [allSessions]);

  return { convs, openConv, poppedConvs, popupWindows, popoutConversation, reclaimConversation };
}
