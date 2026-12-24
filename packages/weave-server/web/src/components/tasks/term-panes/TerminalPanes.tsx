/**
 * Web 终端分屏容器（panel = 右栏 / overlay = 全屏弹层，都在主窗内）。
 * 全部 pane 以稳定 key 绝对定位渲染在同一层：split/拖拽/重排只改坐标，
 * **绝不 unmount xterm**（否则 detach→attach→重放→gap 闪烁）。
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ExternalLink, Minus, RotateCcw, Terminal, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { Overlay } from '@/components/ui/overlay';
import { TerminalView } from '@/components/TerminalView';
import { useToast } from '@/components/Toast';
import { PaneLayoutGrid } from '@/components/popup/PaneLayoutGrid';
import { usePaneDrag, type PaneDropInfo } from '@/components/popup/usePaneDrag';
import { MAX_PANES, layoutGeometry } from '@/components/popup/core/pane-layout';
import { popupSync } from '@/components/popup/core/sync';
import { clearPresence, setPresence } from '@/components/popup/core/presence';
import { focusPopupRecord, makePaneId, openPopupPane } from '@/components/popup/core/open';
import { openPopupWindow } from '@/components/popup/core/window';
import {
  adjustPaneWeights,
  closePane,
  faceKeyOf,
  focusPane,
  minimizePane,
  movePane,
  openPane,
  paneStreamEnded,
  type PaneRecord,
  type PaneSlot,
  reconcilePoppedPanes,
  setPanePopped,
  useTermPanes,
} from './term-pane-store';
import {
  findTerminalPopupWindow,
  reclaimTerminalPopupPane,
} from './pane-transfer';

export function TerminalPanes({
  slot,
  projectId,
  projectLabel,
  sessionId,
}: {
  slot: PaneSlot;
  projectId?: number;
  projectLabel?: string;
  sessionId?: string;
}) {
  const t = useT();
  const { show } = useToast();
  const state = useTermPanes();
  const holder = useRef<HTMLDivElement | null>(null);
  const faceKey = faceKeyOf(slot, sessionId);

  const panes = useMemo(
    () =>
      Object.values(state.panes).filter(
        (p) =>
          p.slot === slot &&
          (projectId === undefined || p.projectId === undefined || p.projectId === projectId) &&
          (sessionId === undefined || p.sessionId === sessionId),
      ),
    [state.panes, slot, projectId, sessionId],
  );
  const layout = state.layouts[faceKey] ?? null;
  const geo = useMemo(() => (layout ? layoutGeometry(layout) : null), [layout]);

  useEffect(() => {
    popupSync.start();
    setPresence(
      'main-terminals',
      Object.values(state.panes)
        .filter((p) => !p.poppedOut)
        .map((p) => p.instanceId),
    );
    return () => clearPresence('main-terminals');
  }, [state.panes]);

  useEffect(() => {
    reconcilePoppedPanes();
    window.addEventListener('storage', reconcilePoppedPanes);
    window.addEventListener('weave:popup-changed', reconcilePoppedPanes);
    return () => {
      window.removeEventListener('storage', reconcilePoppedPanes);
      window.removeEventListener('weave:popup-changed', reconcilePoppedPanes);
    };
  }, []);

  const popout = useCallback(
    (pane: PaneRecord): void => {
      void openPopupPane(
        'terminal',
        {
          paneId: makePaneId('terminal'),
          kind: 'terminal',
          instanceId: pane.instanceId,
          sessionId: pane.sessionId,
          label: pane.label,
          projectId: pane.projectId,
          projectLabel,
        },
        { viewport: { w: 900, h: 620 } },
      ).then((res) => {
        if (!res.ok) {
          if (res.reason === 'blocked') show('error', t('preview.popoutBlocked'));
          else if (res.reason === 'limit') show('error', t('tasks.paneLimit'));
          return;
        }
        setPanePopped(pane.paneId, res.windowId);
      });
    },
    [show, t],
  );

  const onDrop = useCallback(
    (info: PaneDropInfo) => {
      const pane = state.panes[info.paneId];
      if (!pane) return;
      if (info.win && !info.win.self) {
        void popupSync
          .offerDrop(info.win.winId, {
            screenX: info.screenX,
            screenY: info.screenY,
            kind: 'terminal',
            pane: {
              paneId: makePaneId('terminal'),
              kind: 'terminal',
              instanceId: pane.instanceId,
              sessionId: pane.sessionId,
              label: pane.label,
              projectId: pane.projectId,
              projectLabel,
            },
          })
          .then((res) => {
            if (res.ok) {
              closePane(pane.paneId);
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
        const opened = openPopupWindow('terminal', {
          paneId: makePaneId('terminal'),
          kind: 'terminal',
          instanceId: pane.instanceId,
          sessionId: pane.sessionId,
          label: pane.label,
          projectId: pane.projectId,
          projectLabel,
        });
        if (!opened.ok) {
          show('error', t('preview.popoutBlocked'));
          return;
        }
        setPanePopped(pane.paneId, opened.windowId);
        return;
      }
      if (info.over && info.over.target !== info.paneId) {
        movePane(info.paneId, info.over.target, info.over.side);
      }
    },
    [state.panes, show, t],
  );

  const { drag, beginDrag, onDragMove, onDragEnd, remoteHit, remoteOver } = usePaneDrag({
    geo,
    holderRef: holder,
    syncKind: 'terminal',
    onDrop,
  });

  const reclaim = useCallback((pane: PaneRecord): void => {
    const record = findTerminalPopupWindow(pane.instanceId);
    if (record) {
      const popupPane = Object.values(record.panes).find(
        (p) => p.kind === 'terminal' && p.instanceId === pane.instanceId,
      );
      if (popupPane) reclaimTerminalPopupPane(record.windowId, popupPane.paneId);
    }
    setPanePopped(pane.paneId, null);
  }, []);

  const focusPopped = useCallback((pane: PaneRecord): void => {
    const record = findTerminalPopupWindow(pane.instanceId);
    if (record) {
      focusPopupRecord(record, `terminal:${pane.instanceId}`);
      return;
    }
    reconcilePoppedPanes();
  }, []);

  useEffect(() => {
    if (slot !== 'panel') return;
    return popupSync.onDropOffer((offer) => {
      const pane = offer.pane;
      if (offer.kind !== 'terminal' || pane.kind !== 'terminal') {
        return { ok: false, reason: 'kind-mismatch' };
      }
      if (projectId !== undefined && pane.projectId !== undefined && pane.projectId !== projectId) {
        return { ok: false, reason: 'kind-mismatch' };
      }
      const count = Object.values(state.panes).filter(
        (p) => faceKeyOf(p.slot, p.sessionId) === faceKeyOf(slot, pane.sessionId ?? sessionId),
      ).length;
      if (count >= MAX_PANES) return { ok: false, reason: 'limit' };
      return {
        ok: true,
        commit: () => {
          const r = openPane(
            {
              instanceId: pane.instanceId,
              label: pane.label,
              slot,
              sessionId: pane.sessionId,
              projectId: pane.projectId ?? projectId,
            },
            { fromDrop: true },
          );
          return r.ok || r.reason === 'duplicate';
        },
        abort: () => {},
      };
    });
  }, [slot, projectId, sessionId, state.panes]);

  if (!layout || panes.length === 0) return null;

  const activePane = state.active[faceKey];

  return (
    <PaneLayoutGrid
      layout={layout}
      holderRef={holder}
      onAdjustWeights={(path, index, delta) => adjustPaneWeights(faceKey, path, index, delta)}
      paneProps={(paneId) => ({ onPointerDown: () => focusPane(paneId) })}
      paneClassName={(paneId) =>
        cn(
          'rounded-md border bg-black/90',
          activePane === paneId ? 'border-blue-500/50' : 'border-edge/[0.2]',
        )
      }
      dragPaneId={drag?.paneId ?? null}
      dragOver={drag?.over ?? null}
      dragLabel={drag ? state.panes[drag.paneId]?.label : undefined}
      remoteHit={remoteHit}
      overlay={
        remoteOver ? (
          <div className="pointer-events-none absolute inset-1 z-30 flex items-center justify-center rounded-md ring-2 ring-blue-400/70">
            <span className="rounded bg-blue-500/85 px-2 py-1 text-xs font-medium text-white">
              {t('tasks.panePopoutRelease')}
            </span>
          </div>
        ) : null
      }
      renderPane={(_rect, paneId) => {
        const pane = state.panes[paneId];
        if (!pane || pane.slot !== slot) return null;
        const dismiss = pane.exited;
        return (
          <>
            <div
              className={cn(
                'flex shrink-0 items-center justify-between gap-2 border-b border-edge/[0.06] bg-neutral-900/80 px-2 py-1 text-xs text-neutral-300',
                !pane.poppedOut && 'cursor-grab active:cursor-grabbing',
              )}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.stopPropagation();
                beginDrag(paneId, e);
              }}
              onPointerMove={(e) => onDragMove(paneId, e)}
              onPointerUp={(e) => onDragEnd(paneId, e)}
              onPointerCancel={(e) => onDragEnd(paneId, e)}
            >
              <span className="truncate font-medium">{pane.label}</span>
              <span className="flex items-center gap-0.5">
                {!pane.poppedOut && (
                  <button
                    type="button"
                    aria-label={t('tasks.panePopout')}
                    onClick={() => popout(pane)}
                    className="rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                  >
                    <ExternalLink className="size-3.5" />
                  </button>
                )}
                {pane.poppedOut && (
                  <button
                    type="button"
                    aria-label={t('tasks.paneReclaim')}
                    onClick={() => reclaim(pane)}
                    className="rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                  >
                    <RotateCcw className="size-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t(dismiss ? 'tasks.webTerminalDismiss' : 'tasks.webTerminalMinimize')}
                  onClick={() => (dismiss ? closePane(paneId) : minimizePane(paneId))}
                  className="rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
                >
                  {dismiss ? <X className="size-4" /> : <Minus className="size-4" />}
                </button>
              </span>
            </div>
            {pane.poppedOut ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 border border-dashed border-edge/[0.12] text-neutral-600">
                <ExternalLink className="size-5" />
                <span className="text-xs">{t('tasks.panePoppedOut')}</span>
                <span className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={t('tasks.paneFocus')}
                    onClick={() => focusPopped(pane)}
                    className="rounded bg-emerald-500/20 px-2 py-0.5 text-xs text-emerald-300 transition-colors hover:bg-emerald-500/30"
                  >
                    {t('tasks.paneFocus')}
                  </button>
                  <button
                    type="button"
                    aria-label={t('tasks.paneReclaim')}
                    onClick={() => reclaim(pane)}
                    className="rounded bg-blue-500/20 px-2 py-0.5 text-xs text-blue-300 transition-colors hover:bg-blue-500/30"
                  >
                    {t('tasks.paneReclaim')}
                  </button>
                </span>
              </div>
            ) : pane.minimized ? (
              <button
                type="button"
                aria-label={t('tasks.paneRestore')}
                onClick={() => focusPane(pane.paneId)}
                className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 border border-dashed border-edge/[0.12] text-neutral-600 transition-colors hover:bg-edge/[0.04] hover:text-neutral-400"
              >
                <Terminal className="size-4" />
                <span className="text-xs">{t('tasks.webTerminalMinimized')}</span>
              </button>
            ) : (
              <div className="relative min-h-0 flex-1">
                <TerminalView
                  instanceId={pane.instanceId}
                  initialCommand={pane.initialCommand}
                  onExited={(exitCode) => paneStreamEnded(pane.paneId, exitCode)}
                  exitedHint={pane.sessionId ? undefined : t('tasks.webTerminalExited')}
                />
              </div>
            )}
          </>
        );
      }}
    />
  );
}

/** overlay 全屏面（主窗弹层）：有 pane 才渲染（账空 = 面不出现）。右上角「—」只收起
 *  这一层面（pane 账保留、进程照跑），不是关闭。 */
export function TerminalPanesOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const state = useTermPanes();
  if (!open || !Object.values(state.panes).some((p) => p.slot === 'overlay')) return null;
  return (
    <Overlay
      open
      onClose={onClose}
      dismissible={false}
      backdrop="bg-neutral-950/95"
      zIndex={50}
      containerClassName="inset-0 z-50 flex flex-col p-2 sm:p-4"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex items-center justify-end gap-2 pb-2">
        <button
          type="button"
          aria-label={t('tasks.webTerminalMinimize')}
          onClick={onClose}
          className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
        >
          <Minus className="size-4" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <TerminalPanes slot="overlay" />
      </div>
    </Overlay>
  );
}
