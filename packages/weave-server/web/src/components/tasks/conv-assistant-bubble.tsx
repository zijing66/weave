import { memo, type RefObject } from 'react';
import type React from 'react';
import { AlertTriangle, FileCode } from 'lucide-react';
import type { ConvEntry } from './conv-model';
import { hasVisualizeRef, visualizeSegments } from './conv-model';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { ConvRowGate } from './conv-row-gate';
import { AgentTag, CheckBox, Collapsible, ConvDiff, ModelBadge, RawTextButton, agentToneOf } from './conv-widgets';
import { VizSegments } from './VisualizationFrame';
import { ConvInlineWidget } from './conv-widget-pane';
import { ConvToolPreview } from './conv-tool-preview';
import { HighlightArea } from './conv-highlight';

/** token 读数的紧凑形（1.2k / 3.4m）：气泡头一行的空间只够短串。 */
const fmtTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}m` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);

const EMPTY_PICKED: ReadonlySet<string> = new Set();
const EMPTY_ROW_PROPS: React.HTMLAttributes<HTMLDivElement> = {};
const noRowProps = (): React.HTMLAttributes<HTMLDivElement> => EMPTY_ROW_PROPS;

/** 回复气泡（assistant）：markdown / 原样 / 富路径三态、渲染块分段、mermaid 与
 *  MCP widget 附着、失败收尾红字、回退虚线框。只读分享页复用同一实现。 */
function ConvAssistantBubbleInner({
  entry: m,
  sessionId,
  eager,
  rootRef,
  selecting = false,
  picked = EMPTY_PICKED,
  isOpen,
  toggleOpen,
  rowProps = noRowProps,
  agentName,
  agentModel,
  harness,
  projectId,
  onOpenWidget,
  pathSessionId = sessionId,
}: {
  entry: ConvEntry;
  /** 子 agent 名称（会话活动里的 description）。 */
  agentName?: string;
  /** 子 agent 使用的模型。 */
  agentModel?: string | null;
  harness: string;
  projectId: number;
  sessionId: string;
  eager: boolean;
  rootRef: RefObject<HTMLDivElement | null>;
  selecting?: boolean;
  picked?: ReadonlySet<string>;
  isOpen: (key: string) => boolean;
  toggleOpen: (key: string) => void;
  rowProps?: (key: string) => React.HTMLAttributes<HTMLDivElement>;
  onOpenWidget?: (key: string) => void;
  pathSessionId?: string | null;
}) {
  const t = useT();
  const agentTone = m.agentId ? agentToneOf(m.agentId) : null;
  return (
    <ConvRowGate bodyText={m.failed ? null : m.text} eager={eager} rootRef={rootRef}>
      {({ rowRef, active, richable, mode, setMode }) => {
        // 渲染块引用行只在**激活后**才切（滚动期不扫）；无引用行 null。
        const vizSegs = !active || m.failed ? null : hasVisualizeRef(m.text) ? visualizeSegments(m.text) : null;
        const vizCount = vizSegs?.filter((s) => s.kind === 'viz').length ?? 0;
        return (
          <div
            ref={rowRef}
            data-conv-anchor={m.key}
            {...rowProps(m.key)}
            className={cn(
              // touch-manipulation：双击是我们开菜单的手势，压掉移动浏览器的双击缩放
              'weave-conv-row flex touch-manipulation justify-start',
              selecting && 'select-none',
            )}
          >
            {/* 长内容（markdown 里没得换行的长串）在气泡自己里面横滚，
                不把整块对话撑出横向滚动条。过程输出单段（未成叠）与叠层
                顶卡同款右侧滑入——实时进场的第一段也有方向感。 */}
            <div
              className={cn(
                'min-w-0 max-w-[92%] overflow-x-auto rounded-lg border px-2 py-1.5',
                // 气泡边的线色/线宽与输入框、对话区框同款（0.1）：更重会比
                // 那两圈框抢眼（用户报「气泡边框太粗」）
                // 底色一律实心（用户裁决：气泡不要半透明，半透明只留给过程输出
                // 叠层的下层卡边）——半透明底色在白底上被读成「没上色」
                m.failed
                  ? 'border-red-500/40 bg-red-950'
                  : !agentTone &&
                    (m.toolCall === true
                      ? 'border-teal-500/30 bg-teal-950'
                      : 'border-edge/[0.1] bg-neutral-900'),
                // 被回退的段落：红虚线框 + 保留展示（一眼看出已退场）。整块不再降
                // 不透明度（用户裁决：气泡不要半透明），只靠虚线认；线宽与普通气泡
                // 同为 1px，靠颜色提亮而不是加粗
                m.rewound === true && 'border-dashed border-red-500/70',
                m.narration === true && 'weave-card-in',
              )}
              style={
                !m.failed && agentTone
                  ? {
                      backgroundColor: agentTone.card.backgroundColor,
                      ...(m.rewound === true ? {} : { borderColor: agentTone.card.borderColor }),
                    }
                  : undefined
              }
            >
              {m.agentId && (
                <div className="mb-0.5 flex min-w-0 items-center gap-1.5">
                  <AgentTag agentId={m.agentId} agentType={m.agentType} name={agentName} />
                  <ModelBadge model={agentModel} />
                </div>
              )}
              <span className="mb-0.5 flex items-center gap-1.5 text-10 text-neutral-600">
                {formatStamp(m.at)}
                {m.plan === true && (
                  <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-10 font-medium text-amber-300">
                    {t('tasks.convPlan')}
                  </span>
                )}
                {m.preQuestion === true && (
                  <span className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-10 font-medium text-sky-300">
                    {t('tasks.convPreQuestion')}
                  </span>
                )}
                {m.narration === true && (
                  <span
                    className={cn(
                      'shrink-0 rounded px-1 py-px text-10 font-medium',
                      m.toolFailed === true
                        ? 'bg-red-500/15 text-red-300'
                        : agentTone && (m.toolCall === true || m.agentReply === true)
                          ? undefined
                          : m.toolCall === true
                            ? 'bg-teal-500/15 text-teal-300'
                            : 'bg-neutral-500/15 text-neutral-400',
                    )}
                    style={
                      m.toolFailed !== true && agentTone && (m.toolCall === true || m.agentReply === true)
                        ? agentTone.tag
                        : undefined
                    }
                  >
                    {t(
                      m.agentReply === true
                        ? 'tasks.subagentReply'
                        : m.toolCall === true
                          ? m.toolFailed === true
                            ? 'tasks.tool_call_failed'
                            : 'tasks.tool_call'
                          : 'tasks.convNarration',
                    )}
                  </span>
                )}
                {vizSegs && (
                  <span className="shrink-0 rounded bg-violet-500/15 px-1 py-px text-10 font-medium text-violet-300">
                    {t('tasks.convVisual')}
                    {vizCount > 1 ? ` ×${vizCount}` : ''}
                  </span>
                )}
                {m.rewound === true && (
                  <span className="shrink-0 rounded bg-red-500/15 px-1 py-px text-10 font-medium text-red-300">
                    {t('tasks.convRewound')}
                  </span>
                )}
                {m.tokens && (m.tokens.in > 0 || m.tokens.out > 0) && (
                  <Tooltip label={t('tasks.convTokens')} className="ml-auto shrink-0">
                    <span className="inline-flex shrink-0 items-center self-center rounded bg-neutral-500/10 px-1 leading-none text-9 tabular-nums text-neutral-500">
                      ↑{fmtTokens(m.tokens.in)} ↓{fmtTokens(m.tokens.out)}
                    </span>
                  </Tooltip>
                )}
                {/* raw 在富预览左侧：正文形态三态互斥（md/raw/rich），
                    无 tokens 徽标时由 raw 接手 ml-auto（按钮组第一个）；工具调用
                    有结构化预览时不走三态按钮 */}
                {active && !m.tool && (
                  <RawTextButton
                    active={mode === 'raw'}
                    onToggle={() => setMode(mode === 'raw' ? 'md' : 'raw')}
                    mlAuto={!(m.tokens && (m.tokens.in > 0 || m.tokens.out > 0))}
                  />
                )}
                {richable && !m.tool && pathSessionId !== null && (
                  <Tooltip label={t('tasks.convPathRich')} className="shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMode(mode === 'rich' ? 'md' : 'rich');
                      }}
                      className={cn(
                        'inline-flex shrink-0 items-center self-center rounded p-px transition-colors',
                        mode === 'rich' ? 'text-sky-400' : 'text-neutral-600 hover:text-neutral-400',
                      )}
                    >
                      <FileCode className="h-3 w-3" />
                    </button>
                  </Tooltip>
                )}
              </span>
              {/* 宿主报的错不是回答：不排 markdown（原文就是一行技术串），
                  一律红字——系统错误得和正文一眼分得开 */}
              <HighlightArea>
              {m.failed ? (
                <p className="flex items-start gap-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-red-300">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  {m.text}
                </p>
              ) : (
                <>
                  {active ? (
                <Collapsible
                  text={m.text}
                  open={isOpen(m.key)}
                  onToggle={() => toggleOpen(m.key)}
                  disabled={selecting}
                >
                  {/* markdown 段落里的单 \n（软换行）要显示成换行：
                      不加 pre-wrap 会被 HTML 空白折叠并成空格（与
                      user 气泡同款包装）。形态三态互斥：raw = 原样
                      文本（引用行/记号都按原文，不切段不排 md）；
                      md/rich 才按渲染块切段——rich 时路径出 chip。 */}
                  {m.tool ? (
                    <ConvToolPreview tool={m.tool} failed={m.toolFailed === true} />
                  ) : mode === 'raw' ? (
                    <p className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{m.text}</p>
                  ) : vizSegs ? (
                    <VizSegments
                      segments={vizSegs}
                      markdown={(text) => (
                        <AssistantMarkdown text={text} pathSessionId={pathSessionId ?? undefined} richPaths={mode === 'rich'} compact={m.toolCall === true} />
                      )}
                    />
                  ) : (
                    <div className="[&_p]:whitespace-pre-wrap">
                      <AssistantMarkdown text={m.text} pathSessionId={pathSessionId ?? undefined} richPaths={mode === 'rich'} compact={m.toolCall === true} />
                    </div>
                  )}
                  {m.diff && <ConvDiff diff={m.diff} />}
                </Collapsible>
                  ) : (
                    // 未激活（滚动中/未进视口）：纯文本占位，可选中可搜索，
                    // 不解析 markdown、不识别路径——重活等视口稳定再做。
                    <>
                      {m.tool ? (
                        <ConvToolPreview tool={m.tool} failed={m.toolFailed === true} />
                      ) : (
                        <p
                          className={cn(
                            'whitespace-pre-wrap break-words text-neutral-200',
                            m.toolCall === true ? 'text-11 leading-4' : 'text-xs leading-relaxed',
                          )}
                        >
                          {m.text}
                        </p>
                      )}
                      {m.diff && <ConvDiff diff={m.diff} />}
                    </>
                  )}
                </>
              )}
              </HighlightArea>
              {(m.widgets ?? []).map((w) => (
                <ConvInlineWidget
                  key={w.callId}
                  attach={w}
                  sessionId={sessionId}
                  harness={harness}
                  projectId={projectId}
                  active={active}
                  onOpenWidget={onOpenWidget}
                />
              ))}
            </div>
            {selecting && <CheckBox on={picked.has(m.key)} className="ml-1.5 mt-1" />}
          </div>
        );
      }}
    </ConvRowGate>
  );
}

export const ConvAssistantBubble = memo(
  ConvAssistantBubbleInner,
  (a, b) =>
    a.entry === b.entry &&
    a.sessionId === b.sessionId &&
    a.eager === b.eager &&
    a.rootRef === b.rootRef &&
    a.selecting === b.selecting &&
    (!a.selecting || (a.picked?.has(a.entry.key) ?? false) === (b.picked?.has(b.entry.key) ?? false)) &&
    a.toggleOpen === b.toggleOpen &&
    a.rowProps === b.rowProps &&
    a.agentName === b.agentName &&
    a.agentModel === b.agentModel &&
    a.harness === b.harness &&
    a.projectId === b.projectId &&
    a.onOpenWidget === b.onOpenWidget &&
    a.pathSessionId === b.pathSessionId &&
    a.isOpen(a.entry.key) === b.isOpen(b.entry.key),
);
