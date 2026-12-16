import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, Monitor, Plus, X } from 'lucide-react';
import { ScreenPane, type ScreenTarget } from '@/components/ScreenPane';
import { LocalPreviewPicker, type LocalPreviewPick } from '@/components/LocalPreviewPicker';
import {
  addPreviewTarget,
  adjustPreviewWeights,
  closePreviewWall,
  echoPreviewWallPopoutReady,
  flushPreviewWall,
  removePreviewPane,
  requestPreviewWallPopout,
  subscribePreviewWallPopoutReady,
  subscribePreviewWallPopoutRequest,
  usePreviewWall,
} from '@/components/preview-wall-store';
import { layoutGeometry } from '@/components/tasks/term-panes/pane-layout';
import { api, type PreviewCandidate } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';
import { useBackPop } from '@/lib/back-pop';
import { routeToPath } from '@/lib/route';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/**
 * 实时画面墙（监控大屏）：全机可预览目标统一在这里看，不绑项目/会话。
 * 分屏复用终端 pane 布局引擎（网格补位 / 分隔条拖拽 / 最多 6 格），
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
  const [sepDrag, setSepDrag] = useState(false);
  const holder = useRef<HTMLDivElement | null>(null);
  const geo = useMemo(() => (state.layout ? layoutGeometry(state.layout) : null), [state.layout]);

  useBackPop(!standalone && state.open, () => {
    closePreviewWall();
    return true;
  });

  // 独立窗挂载即报 ready；已开着的独立窗收到新弹出请求也回 ready。
  useEffect(() => {
    if (!standalone) return;
    echoPreviewWallPopoutReady();
    return subscribePreviewWallPopoutRequest(echoPreviewWallPopoutReady);
  }, [standalone]);

  // computer-use 类工具一开跑就把目标加进墙并打开；同一会话 60s 冷却
  // （用户手动关掉后不会被下一记工具立即顶开）。
  const autoAt = useRef<Record<string, number>>({});
  useEffect(
    () =>
      subscribeHook(
        (frame) => {
          if (frame.eventType !== 'PreToolUse' || !frame.sessionId) return;
          if (!isPreviewTool(frame)) return;
          const now = Date.now();
          if (now - (autoAt.current[frame.sessionId] ?? 0) < 60_000) return;
          autoAt.current[frame.sessionId] = now;
          void api
            .previewTargets()
            .then((r) => {
              const first = r.targets.find((c) => c.kind === 'cdp') ?? r.targets[0];
              if (first) addPreviewTarget(previewTargetOf(first));
            })
            .catch(() => {});
        },
        ['event.ingested'],
      ),
    [],
  );

  if (!state.open && !standalone) return null;

  const popout = (): void => {
    flushPreviewWall();
    const id = requestPreviewWallPopout();
    const win = window.open(routeToPath({ kind: 'preview-wall' }), `weave-preview-wall:${id}`, 'width=1200,height=800');
    if (!win) {
      show('error', t('preview.popoutBlocked'));
      return;
    }
    win.focus();
    let done = false;
    let cleanup = (): void => {};
    const timer = window.setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
    }, 15_000);
    cleanup = subscribePreviewWallPopoutReady(id, () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      cleanup();
      closePreviewWall();
    });
  };

  const add = (pick: LocalPreviewPick): void => {
    const result = addPreviewTarget({
      instanceId: pick.target,
      target: pick.target,
      projectId: 0,
      label: pick.label,
      source: pick.source,
      transport: pick.source === 'cdp' ? 'jpeg' : undefined,
    });
    if (!result.ok && result.reason === 'limit') show('error', t('preview.wallLimit'));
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

  return createPortal(
    <div className="fixed inset-0 z-[60] flex flex-col bg-neutral-950/95 p-2 sm:p-4">
      <header className="flex shrink-0 items-center gap-2 pb-2">
        <Monitor className="h-4 w-4 shrink-0 text-neutral-400" />
        <span className="truncate text-sm font-semibold text-neutral-200">{t('preview.wallTitle')}</span>
        {addButton}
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
            onClick={() => (standalone ? window.close() : closePreviewWall())}
            className="rounded-md p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </header>
      <div ref={holder} className="relative min-h-0 flex-1 select-none">
        {geo?.panes.map((rect) => {
          const target = state.panes[rect.paneId];
          if (!target) return null;
          return (
            <div
              key={rect.paneId}
              className={cn(
                'absolute overflow-hidden rounded-lg border-2 border-neutral-500/80 bg-black shadow-[0_0_0_1px_rgba(0,0,0,0.8)]',
                sepDrag ? 'transition-none' : 'transition-[left,top,width,height] duration-150 ease-out',
              )}
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.w * 100}%`,
                height: `${rect.h * 100}%`,
              }}
            >
              <ScreenPane target={target} onClose={() => removePreviewPane(rect.paneId)} />
            </div>
          );
        })}
        {geo?.seps.map((sep) => (
          <div
            key={sep.key}
            role="separator"
            className={cn(
              'absolute z-20 touch-none',
              sep.dir === 'row' ? 'w-1.5 cursor-col-resize' : 'h-1.5 cursor-row-resize',
              'bg-transparent transition-colors hover:bg-blue-500/40 active:bg-blue-500/60',
            )}
            style={
              sep.dir === 'row'
                ? { left: `${sep.bx * 100}%`, top: `${sep.y * 100}%`, height: `${sep.h * 100}%`, transform: 'translateX(-50%)' }
                : { top: `${sep.by * 100}%`, left: `${sep.x * 100}%`, width: `${sep.w * 100}%`, transform: 'translateY(-50%)' }
            }
            onPointerDown={(e) => {
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              e.stopPropagation();
              (e.currentTarget as HTMLElement).dataset.px = String(sep.dir === 'row' ? e.clientX : e.clientY);
              setSepDrag(true);
            }}
            onPointerMove={(e) => {
              const el = e.currentTarget as HTMLElement;
              if (!el.dataset.px) return;
              const prev = Number(el.dataset.px);
              const now = sep.dir === 'row' ? e.clientX : e.clientY;
              el.dataset.px = String(now);
              const box = holder.current?.getBoundingClientRect();
              if (!box) return;
              const span = sep.dir === 'row' ? box.width : box.height;
              const delta = (now - prev) / span;
              if (delta !== 0) adjustPreviewWeights(sep.path, sep.index, delta);
            }}
            onPointerUp={(e) => {
              delete (e.currentTarget as HTMLElement).dataset.px;
              setSepDrag(false);
            }}
            onPointerCancel={(e) => {
              delete (e.currentTarget as HTMLElement).dataset.px;
              setSepDrag(false);
            }}
          />
        ))}
        {(!geo || geo.panes.length === 0) && (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-neutral-500">
            <Monitor className="h-8 w-8 text-neutral-700" />
            <p className="px-4 text-center text-xs">{t('preview.wallEmpty')}</p>
            {addButton}
          </div>
        )}
      </div>
      <LocalPreviewPicker open={pickerOpen} onPick={add} onClose={() => setPickerOpen(false)} />
    </div>,
    document.body,
  );
}

/** 独立路由 /preview-wall 的页面组件：只挂画面墙，不加载 dashboard。 */
export function PreviewWallPage() {
  return <PreviewWall standalone />;
}
