import { useEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Monitor, Plus, X } from 'lucide-react';
import { ScreenPane } from '@/components/ScreenPane';
import { LocalPreviewPicker, type LocalPreviewPick } from '@/components/LocalPreviewPicker';
import { getPreviewTargets } from '@/lib/preview-targets-store';
import {
  addPreviewTarget,
  addPreviewTargetToWall,
  adjustPreviewWeights,
  clearPreviewWall,
  closePreviewWall,
  flushPreviewWall,
  movePreviewPane,
  openPreviewWall,
  removePreviewPane,
  takePendingPreviewTarget,
  usePreviewWall,
} from '@/components/preview-wall-store';
import { PaneLayoutGrid } from '@/components/popup/PaneLayoutGrid';
import { usePaneDrag, type PaneDropInfo } from '@/components/popup/usePaneDrag';
import { layoutGeometry } from '@/components/popup/core/pane-layout';
import { targetKeyOf, type ScreenTarget } from '@/components/popup/core/screen-target';
import { popupSync } from '@/components/popup/core/sync';
import { makePaneId } from '@/components/popup/core/open';
import {
  commitPopupHandoff,
  deletePopupWindow,
  listPopupWindows,
} from '@/components/popup/core/records';
import { findPreviewInPopups } from '@/components/popup/core/preview-target-index';
import {
  openPopupWindow,
  openPopupWindowWithPanes,
  subscribeLifecycle,
  waitForPopupReady,
} from '@/components/popup/core/window';
import { capacityFor, parseWindowName } from '@/components/popup/core/policy';
import { PopupWindowPage } from '@/components/popup/compose/PopupWindowPage';
import { api, type PreviewCandidate } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';

/**
 * 实时画面墙（监控大屏）：全机可预览目标统一在这里看，不绑项目/会话。
 * 分屏复用分屏引擎（网格补位 / 分隔条拖拽 / 动态容量），
 * 目标在墙里现选（浏览器页面 / 窗口 / 本机网页服务）。
 */

const SOURCE_OF: Record<PreviewCandidate['kind'], NonNullable<ScreenTarget['source']>> = {
  cdp: 'cdp',
  pid: 'desktop',
  url: 'browser',
};

export function previewTargetOf(candidate: PreviewCandidate): ScreenTarget {
  const source = SOURCE_OF[candidate.kind];
  return {
    instanceId: candidate.key,
    target: candidate.key,
    projectId: 0,
    label: candidate.label,
    source,
    transport: source === 'cdp' ? 'jpeg' : undefined,
  };
}

/** computer-use 类工具（computer / Playwright MCP / playwright-cli）按 toolInput 认。 */
function isPreviewTool(frame: { tool?: string; livePayload?: string }): boolean {
  if (frame.tool && (/computer/i.test(frame.tool) || frame.tool.startsWith('mcp__playwright__'))) return true;
  if (frame.tool !== 'Skill' && frame.tool !== 'Bash') return false;
  try {
    const input = JSON.parse(frame.livePayload ?? '') as { skill?: unknown; command?: unknown };
    return (
      (typeof input.skill === 'string' && /playwright/i.test(input.skill)) ||
      (typeof input.command === 'string' && /playwright-cli/.test(input.command))
    );
  } catch {
    return false;
  }
}

export function PreviewWall({ standalone = false }: { standalone?: boolean }) {
  const t = useT();
  const state = usePreviewWall();
  const { show } = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const holder = useRef<HTMLDivElement | null>(null);
  const geo = useMemo(() => (state.layout ? layoutGeometry(state.layout) : null), [state.layout]);

  useBackPop(!standalone && state.open, () => {
    closePreviewWall();
    return true;
  });

  useEffect(() => {
    if (standalone) return;
    return subscribeLifecycle((msg) => {
      if (msg.type !== 'focus-wall') return;
      openPreviewWall();
      try {
        window.focus();
      } catch {
        /* ignore */
      }
    });
  }, [standalone]);

  // computer-use 类工具一开跑就把目标加进墙并打开；同一会话 60s 冷却
  // （用户手动关掉后不会被下一记工具立即顶开）。仅主窗运行。
  const autoAt = useRef<Record<string, number>>({});
  useEffect(() => {
    if (standalone) return;
    return subscribeHook(
      (frame) => {
        if (frame.eventType !== 'PreToolUse' || !frame.sessionId) return;
        if (!isPreviewTool(frame)) return;
        const now = Date.now();
        if (now - (autoAt.current[frame.sessionId] ?? 0) < 60_000) return;
        autoAt.current[frame.sessionId] = now;
        const cached = getPreviewTargets();
        void (cached && cached.length > 0 ? Promise.resolve({ targets: cached }) : api.previewTargets())
          .then((r) => {
            const first = r.targets.find((c) => c.kind === 'cdp') ?? r.targets[0];
            if (!first) return;
            const result = addPreviewTarget(previewTargetOf(first), { gesture: false });
            if (result.reason === 'queued') show('info', t('preview.wallPending'));
          })
          .catch(() => {});
      },
      ['event.ingested'],
    );
  }, [standalone, show, t]);

  const onDrop = (info: PaneDropInfo): void => {
    const target = state.panes[info.paneId];
    if (!target) return;
    const pane = {
      paneId: makePaneId('preview'),
      kind: 'preview' as const,
      target,
      targetKey: targetKeyOf(target),
      projectId: target.projectId,
    };
    if (info.win && !info.win.self) {
      void popupSync
        .offerDrop(info.win.winId, {
          screenX: info.screenX,
          screenY: info.screenY,
          kind: 'preview',
          pane,
          sourceWindowId: 'main-wall',
        })
        .then((res) => {
          if (res.ok) {
            removePreviewPane(info.paneId);
            return;
          }
          if (res.reason === 'limit') show('error', t('tasks.paneLimit'));
          else if (res.reason === 'kind-mismatch') show('error', t('tasks.paneKindMismatch'));
          else if (res.reason === 'duplicate') show('error', t('tasks.paneDuplicate'));
          else show('error', t('preview.popoutBlocked'));
        });
      return;
    }
    if (!info.win) {
      const opened = openPopupWindow('preview', pane);
      if (!opened.ok) {
        show('error', t('preview.popoutBlocked'));
        return;
      }
      removePreviewPane(info.paneId);
      return;
    }
    if (info.over && info.over.target !== info.paneId) {
      movePreviewPane(info.paneId, info.over.target, info.over.side);
    }
  };

  const { drag, beginDrag, onDragMove, onDragEnd, remoteHit } = usePaneDrag({
    geo,
    holderRef: holder,
    syncKind: 'preview',
    onDrop,
  });

  useEffect(() => {
    return popupSync.onDropOffer((offer) => {
      const pane = offer.pane;
      if (offer.kind !== 'preview' || pane.kind !== 'preview') {
        return { ok: false, reason: 'kind-mismatch' };
      }
      if (Object.values(state.panes).some((target) => targetKeyOf(target) === pane.targetKey)) {
        return { ok: false, reason: 'duplicate' };
      }
      if (offer.sourceWindowId !== 'main-wall') {
        const existing = findPreviewInPopups(listPopupWindows(), pane.targetKey);
        if (existing && existing.windowId !== offer.sourceWindowId) return { ok: false, reason: 'duplicate' };
      }
      const capacity = capacityFor('preview', { w: window.innerWidth, h: window.innerHeight });
      if (Object.keys(state.panes).length >= capacity) return { ok: false, reason: 'limit' };
      return {
        ok: true,
        commit: () => addPreviewTargetToWall(pane.target).ok,
        abort: () => {},
      };
    });
  }, [state.panes]);

  if (!state.open && !standalone) return null;

  const popout = (): void => {
    const targets = Object.values(state.panes);
    if (targets.length === 0) {
      show('error', t('preview.popoutEmpty'));
      return;
    }
    flushPreviewWall();
    const panes = targets.map((target) => ({
      paneId: makePaneId('preview'),
      kind: 'preview' as const,
      target,
      targetKey: targetKeyOf(target),
      projectId: target.projectId,
    }));
    const opened = openPopupWindowWithPanes('preview', panes, {
      viewport: { w: 1200, h: 800 },
      handoff: 'main-wall',
    });
    if (!opened.ok) {
      show('error', t('preview.popoutBlocked'));
      return;
    }
    void waitForPopupReady(opened.windowId).then((ready) => {
      if (!ready) {
        deletePopupWindow(opened.windowId);
        show('error', t('preview.popoutBlocked'));
        return;
      }
      clearPreviewWall();
      commitPopupHandoff(opened.windowId);
    });
  };

  const add = (pick: LocalPreviewPick): void => {
    const result = addPreviewTarget(
      {
        instanceId: pick.target,
        target: pick.target,
        projectId: 0,
        label: pick.label,
        source: pick.source,
        transport: pick.source === 'cdp' ? 'jpeg' : undefined,
      },
      { gesture: true },
    );
    if (!result.ok && result.reason === 'limit') show('error', t('preview.wallLimit'));
    if (!result.ok && result.reason === 'blocked') show('error', t('preview.popoutBlocked'));
    setPickerOpen(false);
  };

  const addButton = (
    <button
      type="button"
      onClick={() => setPickerOpen(true)}
      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-edge/[0.12] px-2 py-1 text-xs text-neutral-300 transition-colors hover:border-edge/[0.24] hover:bg-edge/[0.06] hover:text-neutral-100"
    >
      <Plus className="h-3.5 w-3.5" />
      {t('preview.add')}
    </button>
  );

  return (
    <Overlay
      open
      onClose={closePreviewWall}
      dismissible={false}
      backdrop="bg-neutral-950/95"
      zIndex={60}
      containerClassName="inset-0 z-[60] flex flex-col p-2 sm:p-4"
      className="flex min-h-0 flex-1 flex-col"
    >
      <header className="flex shrink-0 items-center gap-2 pb-2">
        <Monitor className="h-4 w-4 shrink-0 text-neutral-400" />
        <span className="truncate text-sm font-semibold text-neutral-200">{t('preview.wallTitle')}</span>
        {addButton}
        {state.pending.length > 0 && (
          <button
            type="button"
            onClick={() => {
              const target = state.pending[0];
              if (!target) return;
              const result = addPreviewTarget(target, { gesture: true });
              if (result.reason === 'blocked') {
                show('error', t('preview.popoutBlocked'));
                return;
              }
              if (!result.ok && result.reason !== 'duplicate') return;
              takePendingPreviewTarget();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-amber-400/30 bg-amber-500/10 px-2 py-1 text-xs text-amber-200 transition-colors hover:bg-amber-500/20"
          >
            {t('preview.pending', { n: state.pending.length })}
          </button>
        )}
        <span className="flex-1" />
        {!standalone && (
          <Tooltip label={t('preview.popout')} side="bottom">
            <button
              type="button"
              aria-label={t('preview.popout')}
              onClick={popout}
              className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <ExternalLink className="h-4 w-4" />
            </button>
          </Tooltip>
        )}
        <Tooltip label={standalone ? t('preview.closeWindow') : t('preview.closeWall')} side="bottom">
          <button
            type="button"
            aria-label={standalone ? t('preview.closeWindow') : t('preview.closeWall')}
            onClick={() => {
              if (standalone) {
                closePreviewWall();
                window.close();
              } else {
                closePreviewWall();
              }
            }}
            className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </header>
      <PaneLayoutGrid
        layout={state.layout}
        holderRef={holder}
        onAdjustWeights={(path, index, delta) => adjustPreviewWeights(path, index, delta)}
        paneProps={(paneId) => ({
          onPointerDown: (e) => {
            const box = e.currentTarget.getBoundingClientRect();
            if (e.clientY - box.top <= 34) beginDrag(paneId, e);
          },
          onPointerMove: (e) => onDragMove(paneId, e),
          onPointerUp: (e) => onDragEnd(paneId, e),
          onPointerCancel: (e) => onDragEnd(paneId, e),
        })}
        paneClassName={() =>
          'rounded-lg border-2 border-neutral-500/80 bg-black shadow-[0_0_0_1px_rgba(0,0,0,0.8)]'
        }
        dragPaneId={drag?.paneId ?? null}
        dragOver={drag?.over ?? null}
        dragLabel={drag ? state.panes[drag.paneId]?.label : undefined}
        remoteHit={remoteHit}
        renderPane={(_rect, paneId) => {
          const target = state.panes[paneId];
          if (!target) return null;
          return <ScreenPane target={target} onClose={() => removePreviewPane(paneId)} />;
        }}
        empty={
          <div className="flex h-full flex-col items-center justify-center gap-3 text-neutral-500">
            <Monitor className="h-8 w-8 text-neutral-700" />
            <p className="px-4 text-center text-xs">{t('preview.wallEmpty')}</p>
            {addButton}
          </div>
        }
      />
      <LocalPreviewPicker open={pickerOpen} onPick={add} onClose={() => setPickerOpen(false)} />
    </Overlay>
  );
}

/** 独立路由 /preview-wall：预览弹窗走通用弹窗壳；无 window.name 的书签直开回落主墙。 */
export function PreviewWallPage() {
  const identity = useMemo(() => (typeof window === 'undefined' ? null : parseWindowName(window.name)), []);
  useEffect(() => {
    if (identity && identity.kind !== 'preview') window.close();
  }, [identity]);
  if (identity?.kind === 'preview') return <PopupWindowPage />;
  if (identity) return <p className="m-auto animate-pulse text-xs text-neutral-600">…</p>;
  return <PreviewWall standalone />;
}
