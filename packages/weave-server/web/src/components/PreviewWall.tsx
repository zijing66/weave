import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, ExternalLink, Monitor, Plus, Square, X } from 'lucide-react';
import { ScreenPane } from '@/components/ScreenPane';
import { LocalPreviewPicker } from '@/components/LocalPreviewPicker';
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
import {
  commitPopupHandoff,
  deletePopupWindow,
  listPopupWindows,
} from '@/components/popup/core/records';
import { findPreviewInPopups, previewPaneOf } from '@/components/popup/core/preview-target-index';
import {
  openPopupWindow,
  openPopupWindowWithPanes,
  subscribeLifecycle,
  waitForPopupReady,
} from '@/components/popup/core/window';
import { capacityFor, parseWindowName } from '@/components/popup/core/policy';
import { PopupWindowPage } from '@/components/popup/compose/PopupWindowPage';
import { api } from '@/lib/api';
import { screenTargetOfCandidate } from '@/components/preview/preview-target';
import { subscribeHook } from '@/lib/sse';
import { useBackPop } from '@/lib/back-pop';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { useToast } from '@/components/Toast';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { FloatingWindow } from '@/components/ui/floating-window';

/**
 * 实时画面墙（监控大屏）：全机可预览目标统一在这里看，不绑项目/会话。
 * 分屏复用分屏引擎（网格补位 / 分隔条拖拽 / 动态容量），
 * 目标在墙里现选（浏览器页面 / 窗口 / 本机网页服务）。
 */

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
  const { layout } = useUiMode();
  const state = usePreviewWall();
  const { show } = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [opacity, setOpacity] = useState(() => {
    try {
      const raw = Number(localStorage.getItem('weave:preview-wall-window:opacity'));
      if (Number.isFinite(raw) && raw >= 30 && raw <= 100) return Math.round(raw);
    } catch {
      // 坏值回默认
    }
    return 100;
  });
  useEffect(() => {
    try {
      localStorage.setItem('weave:preview-wall-window:opacity', String(opacity));
    } catch {
      // 隐私模式禁写
    }
  }, [opacity]);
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
            const result = addPreviewTarget(screenTargetOfCandidate(first), { gesture: false });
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
    const pane = previewPaneOf(target);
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
      const capacity = capacityFor('preview', {
        w: window.innerWidth,
        h: window.innerHeight,
        mobile: layout === 'mobile',
      });
      if (Object.keys(state.panes).length >= capacity) return { ok: false, reason: 'limit' };
      return {
        ok: true,
        commit: () => addPreviewTargetToWall(pane.target).ok,
        abort: () => {},
      };
    });
  }, [state.panes, layout]);

  if (!state.open && !standalone) return null;

  const popout = (): void => {
    const targets = Object.values(state.panes);
    if (targets.length === 0) {
      show('error', t('preview.popoutEmpty'));
      return;
    }
    flushPreviewWall();
    const panes = targets.map((target) => previewPaneOf(target));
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

  const add = (target: ScreenTarget): void => {
    const result = addPreviewTarget(target, { gesture: true });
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

  const header = (controls?: { maximized: boolean; toggleMaximize: () => void }) => (
    <>
      <Monitor className="h-4 w-4 shrink-0 text-neutral-400" />
      <span className="min-w-0 truncate text-sm font-semibold text-neutral-200">{t('preview.wallTitle')}</span>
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
        <span className="flex shrink-0 items-center gap-1.5" data-no-drag>
          <span className="text-10 text-neutral-500">{t('preview.opacity')}</span>
          <input
            type="range"
            min={30}
            max={100}
            step={5}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
            aria-label={t('preview.opacity')}
            className="h-1 w-16 cursor-pointer accent-blue-500"
          />
          <span className="w-7 text-right font-mono text-10 text-neutral-400">{opacity}%</span>
        </span>
      )}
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
      {controls && (
        <Tooltip label={controls.maximized ? t('app.restoreWindow') : t('app.maximizeWindow')} side="bottom">
          <button
            type="button"
            aria-label={controls.maximized ? t('app.restoreWindow') : t('app.maximizeWindow')}
            onClick={controls.toggleMaximize}
            className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            {controls.maximized ? <Copy className="h-4 w-4" /> : <Square className="h-4 w-4" />}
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
    </>
  );

  const wall = (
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
        'rounded-lg border border-neutral-500/80 shadow-[0_0_0_1px_rgba(0,0,0,0.8)]'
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
  );

  if (standalone) {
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
        <header className="flex shrink-0 items-center gap-2 pb-2">{header()}</header>
        {wall}
        <LocalPreviewPicker open={pickerOpen} onPick={add} onClose={() => setPickerOpen(false)} />
      </Overlay>
    );
  }

  return (
    <FloatingWindow
      open
      onClose={closePreviewWall}
      storageKey="weave:preview-wall-window"
      defaultSize={
        layout === 'mobile' && typeof window !== 'undefined'
          ? { w: Math.round(window.innerWidth * 0.92), h: Math.round(window.innerHeight * 0.78) }
          : { w: 1180, h: 760 }
      }
      minSize={{ w: 360, h: 260 }}
      zIndex={60}
      backdrop="bg-black/50"
      opacity={opacity / 100}
      header={header}
    >
      <div className="flex min-h-0 flex-1 flex-col p-2 sm:p-3">{wall}</div>
      <LocalPreviewPicker open={pickerOpen} onPick={add} onClose={() => setPickerOpen(false)} />
    </FloatingWindow>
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
