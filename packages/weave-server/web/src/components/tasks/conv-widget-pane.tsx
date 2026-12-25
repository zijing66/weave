import { useState } from 'react';
import { ExternalLink, RefreshCw, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { MarqueeText } from './conv-widgets';
import { WidgetFrame } from './WidgetFrame';
import { widgetCardKey, type WidgetCard } from './conv-model';
import type { WidgetAttach } from './conv-types';

/** 气泡内联 MCP App 卡片（规范默认 inline 形态）：与这次工具调用绑定。 */
export function ConvInlineWidget({
  attach,
  sessionId,
  harness,
  projectId,
  active,
  onOpenWidget,
}: {
  attach: WidgetAttach;
  sessionId: string;
  harness: string;
  projectId: number;
  active: boolean;
  onOpenWidget?: (key: string) => void;
}) {
  const t = useT();
  const widget = attach.widget;
  if (!widget) return null;
  const cardKey = widgetCardKey(attach.server, widget.resourceUri);
  return (
    <div className="mt-1.5 overflow-hidden rounded-md border border-edge/[0.12] bg-neutral-950/60">
      <div className="flex items-center justify-between gap-2 border-b border-edge/[0.08] bg-neutral-900/60 px-2 py-1 text-10 text-neutral-400">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 rounded bg-cyan-500/15 px-1 py-px text-10 font-medium text-cyan-300">
            {t('tasks.convWidget')}
          </span>
          <MarqueeText text={`${attach.server} / ${attach.tool}`} className="min-w-0" />
        </span>
        {onOpenWidget && (
          <Tooltip label={t('tasks.widgetOpenPanel')}>
            <button
              type="button"
              aria-label={t('tasks.widgetOpenPanel')}
              onClick={() => onOpenWidget(cardKey)}
              className="shrink-0 rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          </Tooltip>
        )}
      </div>
      {active ? (
        <WidgetFrame
          binding={{
            callId: attach.callId,
            server: attach.server,
            tool: attach.tool,
            widget,
            input: attach.input,
            status: attach.status,
            output: attach.output,
          }}
          sessionId={sessionId}
          harness={harness}
          projectId={projectId}
          displayMode="inline"
        />
      ) : (
        <div className="flex h-24 items-center justify-center text-10 text-neutral-600">
          {t('tasks.vizLoading')}
        </div>
      )}
    </div>
  );
}

/** 实时卡片 tab 内容：卡片页签 strip + 全部卡片 iframe 保活（切页签不重建）。 */
export function ConvWidgetPane({
  cards,
  activeKey,
  onSelect,
  onClose,
  sessionId,
  harness,
  projectId,
}: {
  cards: readonly WidgetCard[];
  activeKey: string | null;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  sessionId: string;
  harness: string;
  projectId: number;
}) {
  const t = useT();
  const [refreshTick, setRefreshTick] = useState<Record<string, number>>({});
  const active = cards.find((c) => c.key === activeKey) ?? cards[cards.length - 1] ?? null;

  if (cards.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-11 text-neutral-600">
        {t('tasks.widgetEmpty')}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 shrink-0 items-end gap-1 overflow-x-auto border-b border-edge/[0.08] bg-neutral-950/40 px-2 pt-1.5">
        {cards.map((card) => {
          const selected = card.key === active?.key;
          return (
            <div
              key={card.key}
              className={cn(
                'flex max-w-[220px] shrink-0 items-center gap-1 rounded-t border border-b-0 px-1.5 py-1 text-10 transition-colors',
                selected
                  ? 'border-edge/[0.12] bg-neutral-900 text-neutral-100'
                  : 'border-transparent text-neutral-500 hover:text-neutral-300',
              )}
            >
              <Tooltip label={card.resourceUri} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onSelect(card.key)}
                  className="flex min-w-0 items-center text-left"
                >
                  <MarqueeText
                    text={`${card.server} / ${card.tool}`}
                    className="min-w-0 flex-1"
                  />
                </button>
              </Tooltip>
              <Tooltip label={t('tasks.widgetTabClose')}>
                <button
                  type="button"
                  aria-label={t('tasks.widgetTabClose')}
                  onClick={() => onClose(card.key)}
                  className="shrink-0 rounded p-0.5 text-neutral-600 hover:bg-edge/[0.08] hover:text-neutral-200"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </Tooltip>
            </div>
          );
        })}
        {active && (
          <Tooltip label={t('tasks.vizRefresh')}>
            <button
              type="button"
              aria-label={t('tasks.vizRefresh')}
              onClick={() => setRefreshTick((prev) => ({ ...prev, [active.key]: (prev[active.key] ?? 0) + 1 }))}
              className="mb-1 ml-auto shrink-0 rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </Tooltip>
        )}
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {cards.map((card) => {
          const selected = card.key === active?.key;
          return (
            <div
              key={card.key}
              className={cn('flex min-h-0 flex-1 flex-col', !selected && 'hidden')}
            >
              <WidgetFrame
                key={`${card.key}:${refreshTick[card.key] ?? 0}`}
                binding={card.binding}
                sessionId={sessionId}
                harness={harness}
                projectId={projectId}
                displayMode="pip"
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
