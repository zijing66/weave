import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HarnessCompaction, HarnessLifecycle } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { promptOf, turnSummaryOf, formatStamp, summarizeEvent } from '@/lib/hook-payload';
import { Skeleton } from '@/components/ui/skeleton';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { API_BASE } from '@/lib/api';
import { conversationOf, imageMarkerSegments, insertLiveEntries, liveEntriesOf, withNarration } from '@/components/tasks/conv-model';
import { convUnits, NarrationStack } from '@/components/tasks/conv-stack';
import { Collapsible, ConvDiff, ImageLightbox } from '@/components/tasks/conv-widgets';
import { ConvToolPreview } from '@/components/tasks/conv-tool-preview';
import { isImageUpload } from '@/components/tasks/attach';
import type { HookEventRow, UploadFile } from '@/lib/api';
import { STALL_SHOW_AFTER_S } from './share-data';

/** 回合收尾族（与 rpg/progress-store 同一口径：Stop / StopFailure / TurnAborted）。 */
const TURN_CLOSE_TYPES = new Set(['Stop', 'StopFailure', 'TurnAborted']);

/** 回合在跑判据：升序事件流里末条 prompt 之后还没遇到任何收尾族事件。 */
export function turnRunning(events: HookEventRow[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (promptOf(e)) return true;
    if (turnSummaryOf(e) || TURN_CLOSE_TYPES.has(e.eventType)) return false;
  }
  return false;
}

/** 只读对话渲染：用户 prompt ∪ 每轮 Stop 总结（与主对话同一取数判据，无投递行/操作）；
 *  末条 prompt 之后还没跟 Stop 总结 = 回合在跑，尾部亮「生成中」脉动。 */
export function ConversationView({
  events,
  narration,
  running,
  sessionId,
  lifecycle,
  compaction,
  shareId,
  loading,
  live,
}: {
  events: HookEventRow[];
  narration: ReadonlyArray<{ at: string | null; text: string }> | null;
  running: boolean;
  sessionId: string;
  lifecycle: HarnessLifecycle | null;
  compaction: HarnessCompaction | null;
  shareId: string;
  /** 三态：null = 首拉未回（出骨架）；false = 已回且无消息（出空态文案）。 */
  loading: boolean | null;
  /** 生成中滚动带素材（最近 40 条不分类型事件）：摘要与停滞计时的判据源。 */
  live?: HookEventRow[];
}) {
  const t = useT();
  const bottomRef = useRef<HTMLDivElement | null>(null);
  // 图片大图预览（用户气泡缩略图点开；src 恒走访客端点 /share/:id/images/:imageId）
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  // 触屏翻页手势挂 coarse 指针（与主对话同判据）；写死 false = 移动端滑动失效。
  const coarse = useUiMode().input === 'touch';

  // 与主对话同一渲染链：events → conversationOf → withNarration（过程输出并入）
  // → live 事件条目（工具调用气泡）→ convUnits（连续旁白折叠层）。只读面 selecting 恒 false。
  const entries = useMemo(() => {
    const base = lifecycle ? withNarration(conversationOf(events, lifecycle, compaction), narration ?? null) : [];
    return live && live.length > 0 ? insertLiveEntries(base, liveEntriesOf(live)) : base;
  }, [events, narration, lifecycle, compaction, live]);
  const units = useMemo(() => convUnits(entries), [entries]);
  // 新消息钉底：仅当**渲染单元数**增加且用户已在底部附近才滚——events.length
  // 每拍微变（旁白键合并/翻页批注入）都触发 scrollIntoView 会表现为反复从头滚
  //（重排时视口先到顶、smooth 钉底再来一遍）。首拍（prev=-1）无条件即时钉底：
  // 进页就落在最新消息上，smooth 会从顶部滚一路、观感是「进页在顶部」。
  const unitCount = units.length;
  const prevUnitCount = useRef(-1);
  useEffect(() => {
    // 空态不记账：首拍 effect 跑在数据到达前（units=0，scrollTo 无内容可滚），
    // 数据到达后 prev 已不是 -1、又不在底部附近就不滚了——首次有内容仍算首拍。
    if (unitCount === 0 || unitCount === prevUnitCount.current) return;
    const first = prevUnitCount.current === -1;
    prevUnitCount.current = unitCount;
    const scroller = bottomRef.current?.closest('main');
    if (first) {
      scroller?.scrollTo({ top: scroller.scrollHeight });
      return;
    }
    const nearBottom =
      scroller == null ||
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
    if (nearBottom) bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [unitCount]);
  // 折叠态机（对齐 SessionMessages）：手动账优先，没记过账 = 最新那条展开
  // （回复与发送各认各的最新；旁白段不认——它们收纳在叠层里）
  const [expanded, setExpanded] = useState<Map<string, boolean>>(new Map());
  const newestAssistantKey = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.role === 'assistant' && e.narration !== true) return e.key;
    }
    return null;
  }, [entries]);
  const newestUserKey = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.role === 'user') return entries[i]!.key;
    }
    return null;
  }, [entries]);
  const isOpen = useCallback(
    (key: string) => expanded.get(key) ?? (key === newestAssistantKey || key === newestUserKey),
    [expanded, newestAssistantKey, newestUserKey],
  );
  const toggleOpen = useCallback(
    (key: string) => setExpanded((prev) => new Map(prev).set(key, !isOpen(key))),
    [isOpen],
  );

  // 生成中的活动证据：最近一条**有摘要**的事件（工具调用/通知都算——与主对话
  // liveText 同判据）；SSE hook 帧不带 live 素材，活动证据只在慢刷时更新。
  const liveText = useMemo(() => {
    if (!running || !live) return null;
    for (let i = live.length - 1; i >= 0; i--) {
      const s = summarizeEvent(live[i]!).trim();
      if (s) return { text: s, at: live[i]!.createdAt };
    }
    return null;
  }, [running, live]);
  // 停滞等待计时：生成中持续 15s 没有新活动才显示「已等待 Xs」（Clock 组件
  // 每秒跳；证据时刻从 liveText.at 来）。
  const [stalledSecs, setStalledSecs] = useState<number | null>(null);
  useEffect(() => {
    if (!running || !liveText) {
      setStalledSecs(null);
      return;
    }
    const base = Date.parse(liveText.at);
    if (!Number.isFinite(base)) {
      setStalledSecs(null);
      return;
    }
    const tick = (): void => {
      const idle = Math.floor((Date.now() - base) / 1000);
      setStalledSecs(idle >= STALL_SHOW_AFTER_S ? idle : null);
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running, liveText]);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3 p-3">
      {/* 首拉未回（左零右满的气泡形状，与对话同构）；数据到了但真没消息才出空态文案 */}
      {entries.length === 0 && !running && loading === null && (
        <div className="flex flex-col gap-3" aria-busy="true">
          {[64, 80, 72, 56].map((w, i) => (
            <div key={i} className={`flex ${i % 2 ? 'justify-end' : 'justify-start'}`}>
              <Skeleton className={`${i % 2 ? 'h-9' : 'h-16 w-full'} rounded-lg`} style={{ maxWidth: `${w}%` }} />
            </div>
          ))}
        </div>
      )}
      {entries.length === 0 && !running && loading === false && (
        <p className="py-8 text-center text-xs text-neutral-600">{t('share.noMessages')}</p>
      )}
      {units.map((unit) => {
        if (unit.kind === 'rewind') return null;
        if (unit.kind === 'group') {
          // group/stack：桌面翻页箭头挂 hover 在这层（opacity-0 → group-hover 显）
          return (
            <div key={unit.group.key} className="flex justify-start group/stack">
              <NarrationStack group={unit.group} sessionId={sessionId} active selecting={false} coarse={coarse} previewable={false} isOpen={isOpen} toggleOpen={toggleOpen} />
            </div>
          );
        }
        const m = unit.entry;
        if (m.role === 'user') {
          // 带图条目按 `[Image #N]` 记号把图内联回正文（主对话同款切段）；图
          // 源走访客端点（share cookie 认可 + 会话归属校验），不是主站 /images。
          const images = (m.attachments ?? []).filter(isImageUpload);
          const inlineSegs = images.length > 0 ? imageMarkerSegments(m.text, images) : null;
          const inlinedIds = new Set<string>();
          for (const s of inlineSegs ?? []) if (s.kind === 'image') inlinedIds.add(s.image.id);
          const previewAtts = images.filter((a) => !inlinedIds.has(a.id));
          const imgSrc = (a: UploadFile): string => `${API_BASE}/share/${shareId}/images/${a.id}`;
          return (
            <div key={m.key} className="flex items-end justify-end gap-1">
              {/* 三分色对齐（b00b110c）：蓝=用户手敲，紫=其他会话发来（weave 投递或宿主 SendMessage） */}
              <div
                className={`min-w-0 max-w-[85%] rounded-lg border px-2 py-1.5 ${
                  m.fromWeave === true || m.fromName != null
                    ? 'border-violet-500/40 bg-violet-950'
                    : 'border-blue-500/40 bg-blue-900'
                }`}
              >
                <div className="mb-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  {m.fromWeave && (
                    <span className="shrink-0 rounded bg-blue-500/15 px-1 py-px text-10 font-medium text-blue-300">weave</span>
                  )}
                  {/* 其他会话发来的（宿主 SendMessage）：挂发送方会话名，与主对话同款 */}
                  {m.fromName != null && m.fromWeave !== true && (
                    <span className="shrink-0 rounded border border-edge/[0.12] px-1 py-px text-10 text-neutral-400">{m.fromName}</span>
                  )}
                  <span className="ml-auto shrink-0 text-10 text-neutral-400">{formatStamp(m.at)}</span>
                </div>
                {/* 未内联的图（老消息无记号）出缩略图行 */}
                {previewAtts.length > 0 && (
                  <div className="mb-1 flex flex-wrap gap-1.5">
                    {previewAtts.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setLightbox({ src: imgSrc(a), alt: a.name })}
                        className="block h-14 w-14 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                      >
                        <img src={imgSrc(a)} alt={a.name} className="h-full w-full object-cover" loading="lazy" />
                      </button>
                    ))}
                  </div>
                )}
                {/* 长发送气泡同规收纳：超六行收三行 + 底部渐隐（与主对话同款）。
                    带图分段不收（收了会把图藏进渐隐，主对话同判据）。 */}
                {inlineSegs ? (
                  <div className="flex flex-col gap-1 [&_p]:whitespace-pre-wrap">
                    {inlineSegs.map((seg, i) =>
                      seg.kind === 'image' ? (
                        <button
                          key={i}
                          type="button"
                          onClick={() => setLightbox({ src: imgSrc(seg.image), alt: seg.image.name })}
                          className="block h-20 w-20 overflow-hidden rounded border border-edge/[0.12] bg-neutral-950"
                        >
                          <img src={imgSrc(seg.image)} alt={seg.image.name} className="h-full w-full object-cover" loading="lazy" />
                        </button>
                      ) : seg.text.trim() ? (
                        <div key={i} className="[&_p]:whitespace-pre-wrap break-words text-xs leading-relaxed">
                          <AssistantMarkdown text={seg.text} />
                        </div>
                      ) : null,
                    )}
                  </div>
                ) : (
                  <Collapsible text={m.text} open={isOpen(m.key)} onToggle={() => toggleOpen(m.key)} disabled={false}>
                    <div className="[&_p]:whitespace-pre-wrap break-words text-xs leading-relaxed">
                      <AssistantMarkdown text={m.text} />
                    </div>
                  </Collapsible>
                )}
              </div>
            </div>
          );
        }
        if (m.role === 'assistant') {
          return (
            <div key={m.key} className="flex items-end justify-start gap-1">
              <div
                className={`min-w-0 max-w-[92%] rounded-lg border px-2 py-1.5 ${
                  m.failed
                    ? 'border-red-500/40 bg-red-950'
                    : m.toolCall === true
                      ? 'border-teal-500/30 bg-teal-950'
                      : 'border-edge/[0.1] bg-neutral-900'
                }`}
              >
                <div className="mb-0.5 flex items-center gap-1.5 text-10 text-neutral-600">
                  {formatStamp(m.at)}
                  {m.narration === true && (
                    <span
                      className={`shrink-0 rounded px-1 py-px text-10 font-medium ${
                        m.toolCall === true
                          ? 'bg-teal-500/15 text-teal-300'
                          : 'bg-neutral-500/15 text-neutral-400'
                      }`}
                    >
                      {t(m.toolCall === true ? 'tasks.tool_call' : 'tasks.convNarration')}
                    </span>
                  )}
                </div>
                <Collapsible text={m.text} open={isOpen(m.key)} onToggle={() => toggleOpen(m.key)} disabled={false}>
                  {m.tool ? (
                    <ConvToolPreview tool={m.tool} failed={m.toolFailed === true} />
                  ) : (
                    <div className="[&_p]:whitespace-pre-wrap">
                      <AssistantMarkdown text={m.text} compact={m.toolCall === true} />
                    </div>
                  )}
                  {m.diff && <ConvDiff diff={m.diff} />}
                </Collapsible>
              </div>
            </div>
          );
        }
        return null;
      })}
      {running && (
        <div className="flex items-end justify-start gap-1">
          <div className="flex items-center gap-2 rounded-lg border border-edge/[0.1] bg-neutral-900 px-2 py-1.5 text-xs text-neutral-400">
            <span className="inline-flex gap-1" aria-hidden>
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 [animation-delay:0ms]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 [animation-delay:150ms]" />
              <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 [animation-delay:300ms]" />
            </span>
            {t('share.guestRunning')}
            {stalledSecs != null && (
              <span className="shrink-0 text-10 text-neutral-500 tabular-nums">
                {t('share.guestStalled', { s: stalledSecs })}
              </span>
            )}
          </div>
        </div>
      )}
      <div ref={bottomRef} />
      {lightbox && <ImageLightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />}
    </div>
  );
}
