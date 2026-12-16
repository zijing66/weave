import { useEffect, useMemo, useRef, useState } from 'react';
import { Minus, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { subscribePush } from '@/lib/sse';
import { TerminalView } from '@/components/TerminalView';
import { ScreenPane } from '@/components/ScreenPane';
import { LocalPreviewPicker, type LocalPreviewPick } from '@/components/LocalPreviewPicker';
import { ConversationPane } from '@/components/tasks/term-panes/ConversationPane';
import { closeTerminalPopupPane } from '@/components/tasks/term-panes/pane-transfer';
import { PaneLayoutGrid } from '../PaneLayoutGrid';
import { usePaneDrag, type PaneDropInfo } from '../usePaneDrag';
import {
  adjustPopupWindowWeights,
  attachPopupPane,
  detachPopupPane,
  listPopupWindows,
  movePopupPane,
  readPopupWindow,
  reclaimPopupPane,
  updatePopupPane,
  updatePopupWindowCapacity,
  usePopupWindows,
} from '../core/records';
import {
  clientOfScreen,
  decodeLayout,
  hitTestPane,
  layoutGeometry,
  type LayoutNode,
} from '../core/pane-layout';
import { paneKeyOf, parseWindowName, projectLabelsOf } from '../core/policy';
import { targetKeyOf } from '../core/screen-target';
import {
  findPreviewInPopups,
  findPreviewInWallGlobal,
  focusPreviewWallSurface,
} from '../core/preview-target-index';
import { popupSync } from '../core/sync';
import { clearPresence, setPresence } from '../core/presence';
import { focusPopupRecord, makePaneId } from '../core/open';
import { claimPopupForPage, closePopupWindowExplicit, openPopupWindow, subscribeFocusRequest } from '../core/window';
import type { PopupPane, PopupWindowRecord } from '../core/types';

function clonePaneForNewWindow(pane: PopupPane): PopupPane {
  return { ...pane, paneId: makePaneId(pane.kind) };
}

function clearConversationCarry(sessionId: string): void {
  try {
    localStorage.removeItem(`weave:pane-term-carry:${sessionId}`);
  } catch {
    /* ignore */
  }
}

function layoutOf(record: PopupWindowRecord): LayoutNode | null {
  const decoded = decodeLayout(record.layout);
  if (decoded) return decoded;
  const first = Object.keys(record.panes)[0];
  return first ? { kind: 'pane', paneId: first } : null;
}

export function PopupWindowPage() {
  const t = useT();
  const { show } = useToast();
  const identity = useMemo(() => (typeof window === 'undefined' ? null : parseWindowName(window.name)), []);
  const [claimed, setClaimed] = useState(false);
  const records = usePopupWindows();
  const record = identity ? records.find((r) => r.windowId === identity.windowId) ?? null : null;
  const holder = useRef<HTMLDivElement | null>(null);
  const [flashPaneId, setFlashPaneId] = useState<string | null>(null);
  const [exitedInstances, setExitedInstances] = useState<Record<string, true>>({});
  const [previewPickerOpen, setPreviewPickerOpen] = useState(false);

  useEffect(() => {
    if (!identity) {
      window.close();
      return;
    }
    const claimedPage = claimPopupForPage(identity.windowId);
    if (!claimedPage) {
      window.close();
      return;
    }
    setClaimed(true);
    return claimedPage.cleanup;
  }, [identity]);

  useEffect(() => {
    if (!identity) return;
    const update = (): void => {
      updatePopupWindowCapacity(identity.windowId, { w: window.innerWidth, h: window.innerHeight });
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [identity]);

  useEffect(() => {
    if (!identity || !claimed) return;
    if (!record) {
      window.close();
    }
  }, [identity, claimed, record]);

  useEffect(() => {
    if (!identity) return;
    return subscribeFocusRequest(identity.windowId, () => {
      /* focus 已由 subscribeFocusRequest 处理；闪烁由 flash-pane 广播 */
    });
  }, [identity]);

  useEffect(() => {
    if (!record) return;
    let timer: number | undefined;
    return popupSync.onFlashPane((paneKey) => {
      const hit = Object.values(record.panes).find((pane) => paneKeyOf(pane) === paneKey);
      if (!hit) return;
      window.focus();
      setFlashPaneId(hit.paneId);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setFlashPaneId(null), 1800);
    });
  }, [record]);

  const shownInstances = useMemo(
    () =>
      record
        ? Object.values(record.panes)
            .filter((pane): pane is Extract<PopupPane, { kind: 'terminal' }> => pane.kind === 'terminal')
            .map((pane) => pane.instanceId)
        : [],
    [record],
  );

  useEffect(() => {
    popupSync.start();
    if (!identity) return;
    const key = `popup:${identity.windowId}`;
    setPresence(key, shownInstances);
    return () => clearPresence(key);
  }, [identity, shownInstances]);

  useEffect(() => {
    return subscribePush<{ bySession?: Record<string, string> }>('webInstance', (payload) => {
      if (!payload.bySession) return;
      const current = identity ? readPopupWindow(identity.windowId) : null;
      if (!current) return;
      for (const pane of Object.values(current.panes)) {
        if (pane.kind !== 'terminal' || !pane.sessionId) continue;
        const live = payload.bySession[pane.sessionId];
        if (live === undefined) {
          detachPopupPane(current.windowId, pane.paneId);
        } else if (live !== pane.instanceId) {
          updatePopupPane(current.windowId, { ...pane, instanceId: live });
        }
      }
    });
  }, [identity]);

  const layout = record ? layoutOf(record) : null;
  const geo = useMemo(() => (layout ? layoutGeometry(layout) : null), [layout]);

  const onDrop = (info: PaneDropInfo): void => {
    if (!record) return;
    const pane = record.panes[info.paneId];
    if (!pane) return;
    if (info.win && !info.win.self) {
      void popupSync
        .offerDrop(info.win.winId, {
          screenX: info.screenX,
          screenY: info.screenY,
          kind: record.kind,
          pane: clonePaneForNewWindow(pane),
          sourceWindowId: record.windowId,
        })
        .then((res) => {
          if (res.ok) {
            detachPopupPane(record.windowId, info.paneId);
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
      const opened = openPopupWindow(record.kind, clonePaneForNewWindow(pane));
      if (!opened.ok) {
        show('error', t('preview.popoutBlocked'));
        return;
      }
      detachPopupPane(record.windowId, info.paneId);
      return;
    }
    if (info.over && info.over.target !== info.paneId) {
      movePopupPane(record.windowId, info.paneId, info.over.target, info.over.side);
    }
  };

  const { drag, beginDrag, onDragMove, onDragEnd, remoteHit } = usePaneDrag({
    geo,
    holderRef: holder,
    syncKind: record?.kind,
    onDrop,
  });

  useEffect(() => {
    if (!record) return;
    return popupSync.onDropOffer((offer) => {
      if (offer.kind !== record.kind || offer.pane.kind !== record.kind) {
        return { ok: false, reason: 'kind-mismatch' };
      }
      if (record.state !== 'active') return { ok: false, reason: 'closed' };
      if (Object.values(record.panes).some((pane) => paneKeyOf(pane) === paneKeyOf(offer.pane))) {
        return { ok: false, reason: 'duplicate' };
      }
      if (offer.pane.kind === 'preview') {
        if (offer.sourceWindowId !== 'main-wall' && findPreviewInWallGlobal(offer.pane.targetKey)) {
          return { ok: false, reason: 'duplicate' };
        }
        const existing = findPreviewInPopups(listPopupWindows(), offer.pane.targetKey);
        if (existing && existing.windowId !== offer.sourceWindowId) return { ok: false, reason: 'duplicate' };
      }
      if (Object.keys(record.panes).length >= record.capacity) return { ok: false, reason: 'limit' };
      const c = clientOfScreen(offer.screenX, offer.screenY);
      const box = holder.current?.getBoundingClientRect();
      const over = geo && box ? hitTestPane(geo, box, c.x, c.y) : null;
      return {
        ok: true,
        commit: () => {
          const res = attachPopupPane(
            record.windowId,
            { ...offer.pane, paneId: makePaneId(record.kind) },
            over?.target,
            over?.side,
          );
          return res.ok;
        },
        abort: () => {},
      };
    });
  }, [record, geo]);

  if (!record || !layout || !geo) {
    return <p className="m-auto animate-pulse text-xs text-neutral-600">…</p>;
  }

  if (record.handoff === 'main-wall') {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 bg-neutral-950 text-xs text-neutral-600">
        <span className="animate-pulse">{t('hooks.loading')}</span>
      </div>
    );
  }

  const labels = projectLabelsOf(record);
  const kindLabel = t(record.kind === 'conversation' ? 'popup.kindConversation' : record.kind === 'terminal' ? 'popup.kindTerminal' : 'popup.kindPreview');

  const addPreview = (pick: LocalPreviewPick): void => {
    const target = {
      instanceId: pick.target,
      target: pick.target,
      projectId: 0,
      label: pick.label,
      source: pick.source,
      transport: pick.source === 'cdp' ? ('jpeg' as const) : undefined,
    };
    const key = targetKeyOf(target);
    if (findPreviewInWallGlobal(key)) {
      focusPreviewWallSurface();
      setPreviewPickerOpen(false);
      return;
    }
    const existing = findPreviewInPopups(listPopupWindows(), key);
    if (existing) {
      focusPopupRecord(existing, `preview:${key}`);
      setPreviewPickerOpen(false);
      return;
    }
    const res = attachPopupPane(record.windowId, {
      paneId: makePaneId('preview'),
      kind: 'preview',
      target,
      targetKey: key,
      projectId: target.projectId,
    });
    if (!res.ok && res.reason === 'limit') {
      const opened = openPopupWindow('preview', {
        paneId: makePaneId('preview'),
        kind: 'preview',
        target,
        targetKey: key,
        projectId: target.projectId,
      });
      if (!opened.ok) show('error', t('preview.popoutBlocked'));
    }
    setPreviewPickerOpen(false);
  };

  return (
    <div className="flex h-full flex-col bg-neutral-950 p-1">
      <header className="flex h-10 shrink-0 items-center gap-1.5 px-1 text-10 text-neutral-500">
        <span className="truncate font-medium text-neutral-400">{kindLabel}</span>
        {labels.map((label) => (
          <span key={label} className="max-w-[180px] truncate rounded bg-edge/[0.08] px-1.5 py-0.5 text-neutral-300">
            {label}
          </span>
        ))}
        {record.kind === 'preview' && (
          <button
            type="button"
            onClick={() => setPreviewPickerOpen(true)}
            className="ml-1 inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.12] px-1.5 py-0.5 text-10 text-neutral-300 transition-colors hover:bg-edge/[0.06] hover:text-neutral-100"
          >
            + {t('preview.add')}
          </button>
        )}
        <button
          type="button"
          aria-label={t('preview.closeWindow')}
          onClick={() => {
            for (const pane of Object.values(record.panes)) {
              if (pane.kind === 'conversation') clearConversationCarry(pane.sessionId);
            }
            closePopupWindowExplicit(record.windowId);
            window.close();
          }}
          className="ml-auto shrink-0 rounded p-0.5 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
        >
          <X className="size-3.5" />
        </button>
      </header>
      <PaneLayoutGrid
        layout={layout}
        holderRef={holder}
        onAdjustWeights={(path, index, delta) => adjustPopupWindowWeights(record.windowId, path, index, delta)}
        paneProps={(paneId) => ({
          onPointerDown: (e) => {
            const box = e.currentTarget.getBoundingClientRect();
            if (e.clientY - box.top <= 34) beginDrag(paneId, e);
          },
          onPointerMove: (e) => onDragMove(paneId, e),
          onPointerUp: (e) => onDragEnd(paneId, e),
          onPointerCancel: (e) => onDragEnd(paneId, e),
        })}
        paneClassName={() => 'rounded-md border border-edge/[0.2]'}
        dragPaneId={drag?.paneId ?? null}
        dragOver={drag?.over ?? null}
        dragLabel={(() => {
          const pane = drag ? record.panes[drag.paneId] : undefined;
          if (!pane) return undefined;
          return pane.kind === 'preview' ? pane.target.label : pane.label;
        })()}
        remoteHit={remoteHit}
        flashPaneId={flashPaneId}
        renderPane={(_rect, paneId) => {
          const pane = record.panes[paneId];
          if (!pane) return null;
          if (pane.kind === 'conversation') {
            return (
              <ConversationPane
                headerCursor={drag?.paneId === paneId ? 'grabbing' : 'grab'}
                sessionId={pane.sessionId}
                projectId={pane.projectId}
                label={pane.label}
                projectLabel={pane.projectLabel}
                onClose={() => {
                  clearConversationCarry(pane.sessionId);
                  detachPopupPane(record.windowId, paneId);
                }}
                onFrameReclaim={() => reclaimPopupPane(record.windowId, paneId)}
                initialTermInstance={pane.internalTerminal?.instanceId}
                onTermInstanceChange={(instanceId) =>
                  updatePopupPane(record.windowId, {
                    ...pane,
                    internalTerminal: instanceId ? { instanceId } : undefined,
                  })
                }
              />
            );
          }
          if (pane.kind === 'terminal') {
            return (
              <>
                <div
                  className={cn(
                    'flex shrink-0 items-center gap-2 border-b border-edge/[0.06] bg-neutral-900/80 px-2 py-1 text-10 text-neutral-500',
                    drag?.paneId === paneId ? 'cursor-grabbing' : 'cursor-grab',
                  )}
                >
                  <span className="min-w-0 truncate">{pane.label}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      aria-label={t('tasks.webTerminalMinimize')}
                      onClick={() => detachPopupPane(record.windowId, paneId)}
                      className="shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.06] hover:text-neutral-300"
                    >
                      <Minus className="size-3" />
                    </button>
                    {exitedInstances[pane.instanceId] && (
                      <button
                        type="button"
                        aria-label={t('tasks.webTerminalDismiss')}
                        onClick={() => closeTerminalPopupPane(record.windowId, paneId)}
                        className="shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.06] hover:text-neutral-300"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </span>
                </div>
                <TerminalView
                  instanceId={pane.instanceId}
                  onExited={() =>
                    setExitedInstances((prev) =>
                      prev[pane.instanceId] ? prev : { ...prev, [pane.instanceId]: true },
                    )
                  }
                />
              </>
            );
          }
          return <ScreenPane target={pane.target} onClose={() => detachPopupPane(record.windowId, paneId)} />;
        }}
      />
      <LocalPreviewPicker
        open={previewPickerOpen}
        onPick={addPreview}
        onClose={() => setPreviewPickerOpen(false)}
      />
    </div>
  );
}
