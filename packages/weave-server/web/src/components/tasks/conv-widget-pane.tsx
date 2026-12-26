import { useState } from 'react';
import { ExternalLink, RefreshCw, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { formatStamp } from '@/lib/hook-payload';
import { cn } from '@/lib/utils';
import { MarqueeText } from './conv-widgets';
import { WidgetFrame } from './WidgetFrame';
import type { WidgetHistoryEntry, WidgetToolTab } from './conv-model';
import type { WidgetAttach } from './conv-types';

function historyLabel(entry: WidgetHistoryEntry, readOnlyLabel: string): string {
  const stamp = entry.atIso ? formatStamp(entry.atIso) : entry.callId.slice(0, 8);
  const tail = entry.binding.status === 'error' ? ' · error' : '';
  return `${stamp}${tail}${entry.readOnly ? ` · ${readOnlyLabel}` : ''}`;
}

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
  onOpenWidget?: (callId: string) => void;
}) {
  const t = useT();
  const widget = attach.widget;
  if (!widget) return null;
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
              onClick={() => onOpenWidget(attach.callId)}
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
          readOnly={attach.readOnly === true}
        />
      ) : (
        <div className="flex h-24 items-center justify-center text-10 text-neutral-600">
          {t('tasks.vizLoading')}
        </div>
      )}
    </div>
  );
}

/** 实时卡片 tab 内容：一个卡片工具一个页签，页签内按历史下拉切换调用实例。 */
export function ConvWidgetPane({
  tabs,
  activeKey,
  activeCallId,
  onSelect,
  onSelectCall,
  onClose,
  sessionId,
  harness,
  projectId,
}: {
  tabs: readonly WidgetToolTab[];
  activeKey: string | null;
  activeCallId: string | null;
  onSelect: (key: string) => void;
  onSelectCall: (callId: string) => void;
  onClose: (key: string) => void;
  sessionId: string;
  harness: string;
  projectId: number;
}) {
  const t = useT();
  const [refreshTick, setRefreshTick] = useState<Record<string, number>>({});
  const active = tabs.find((tab) => tab.key === activeKey) ?? tabs[tabs.length - 1] ?? null;
  const activeEntry = active
    ? activeCallId
      ? active.history.find((entry) => entry.callId === activeCallId) ?? active.latest
      : active.latest
    : null;

  if (tabs.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4 text-11 text-neutral-600">
        {t('tasks.widgetEmpty')}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 shrink-0 items-end gap-1 overflow-x-auto border-b border-edge/[0.08] bg-neutral-950/40 px-2 pt-1.5">
        {tabs.map((tab) => {
          const selected = tab.key === active?.key;
          return (
            <div
              key={tab.key}
              className={cn(
                'flex max-w-[220px] shrink-0 items-center gap-1 rounded-t border border-b-0 px-1.5 py-1 text-10 transition-colors',
                selected
                  ? 'border-edge/[0.12] bg-neutral-900 text-neutral-100'
                  : 'border-transparent text-neutral-500 hover:text-neutral-300',
              )}
            >
              <Tooltip label={`${tab.server} / ${tab.tool}`} className="min-w-0">
                <button
                  type="button"
                  onClick={() => onSelect(tab.key)}
                  className="flex min-w-0 items-center text-left"
                >
                  <MarqueeText
                    text={`${tab.server} / ${tab.tool}`}
                    className="min-w-0 flex-1"
                  />
                </button>
              </Tooltip>
              <Tooltip label={t('tasks.widgetTabClose')}>
                <button
                  type="button"
                  aria-label={t('tasks.widgetTabClose')}
                  onClick={() => onClose(tab.key)}
                  className="shrink-0 rounded p-0.5 text-neutral-600 hover:bg-edge/[0.08] hover:text-neutral-200"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </Tooltip>
            </div>
          );
        })}
      </div>
      {active && activeEntry && (
        <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.08] px-2 py-1.5">
          <span className="shrink-0 text-10 text-neutral-500">{t('tasks.widgetHistory')}</span>
          <select
            value={activeEntry.callId}
            onChange={(e) => onSelectCall(e.target.value)}
            aria-label={t('tasks.widgetHistory')}
            className="min-w-0 flex-1 rounded border border-edge/[0.12] bg-neutral-950/60 px-1.5 py-0.5 text-10 text-neutral-300 outline-none"
          >
            {active.history.map((entry) => (
              <option key={entry.callId} value={entry.callId}>
                {historyLabel(entry, t('tasks.widgetReadOnly'))}
              </option>
            ))}
          </select>
          <Tooltip label={t('tasks.vizRefresh')}>
            <button
              type="button"
              aria-label={t('tasks.vizRefresh')}
              onClick={() =>
                setRefreshTick((prev) => ({
                  ...prev,
                  [activeEntry.callId]: (prev[activeEntry.callId] ?? 0) + 1,
                }))
              }
              className="shrink-0 rounded p-0.5 text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </Tooltip>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {tabs.map((tab) => {
          const selectedTab = tab.key === active?.key;
          const entry = selectedTab ? activeEntry ?? tab.latest : tab.latest;
          return (
            <div
              key={tab.key}
              className={cn('flex min-h-0 flex-1 flex-col', !selectedTab && 'hidden')}
            >
              <WidgetFrame
                key={`${entry.callId}:${refreshTick[entry.callId] ?? 0}`}
                binding={entry.binding}
                sessionId={sessionId}
                harness={harness}
                projectId={projectId}
                displayMode="pip"
                readOnly={entry.readOnly}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
