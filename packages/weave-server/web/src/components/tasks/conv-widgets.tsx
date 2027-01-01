import { useLayoutEffect, useRef, useState, useEffect, useCallback } from 'react';
import type React from 'react';
import { Bot, Check, ChevronDown, MessageSquareText, RotateCcw, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { useBackPop } from '@/lib/back-pop';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import type { ConvEntry } from './conv-model';
import { isRemotePrompt, stripVisualizeRefs } from './conv-model';
import { isImageUpload } from './attach';
import { api, API_BASE } from '@/lib/api';
import type { ConvImageEntry, ConvImageTag } from '@/lib/conv-image';
import { collapseDiff, diffLines } from '@/lib/text-diff';
import { CONV_SCROLLER_ATTR } from '@/lib/visualization';
import { DiffRows } from '@/components/ui/diff-rows';
import { DownloadButton } from '@/components/ui/download-button';

/** 工具调用气泡里的 diff 块（Edit/MultiEdit/Write）：增行绿、删行红，折叠长段。 */
export function ConvDiff({ diff }: { diff: { before: string; after: string } }) {
  return (
    <div className="mt-1 overflow-hidden rounded border border-edge/[0.08] font-mono text-10">
      <DiffRows rows={collapseDiff(diffLines(diff.before, diff.after), 2)} />
    </div>
  );
}

/** 上下文压缩分隔行：标出历史在这里断过一次（主对话与分享页共用）。 */
export function ConvCompactionRow({ at }: { at: string }) {
  const t = useT();
  return (
    <div className="weave-conv-row flex items-center gap-2 py-1 text-10 text-neutral-600">
      <span className="h-px flex-1 bg-edge/[0.08]" />
      <span className="shrink-0">
        {t('hooks.mindmap.compactTag')} · {formatStamp(at)}
      </span>
      <span className="h-px flex-1 bg-edge/[0.08]" />
    </div>
  );
}

/** 子 agent 配色：按 agentId 哈希取 360° 色相（不存储，刷新/分享/跨叠一致）；
 *  跳过 teal/cyan 色带，避免与主 agent 工具调用撞色。明度/饱和度/透明度
 *  走 index.css 的 `--agent-*` 变量随主题翻转——浅色下与普通工具调用气泡
 *  同款（浅底深字），深色保持原样。 */
export interface AgentTone {
  card: React.CSSProperties;
  edge: React.CSSProperties;
  tag: React.CSSProperties;
}

function fnv1a(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function agentToneOf(agentId: string): AgentTone {
  const raw = fnv1a(agentId) % 300;
  const hue = raw >= 150 ? raw + 60 : raw;
  return {
    card: {
      borderColor: `hsl(${hue} var(--agent-card-bd-s) var(--agent-card-bd-l) / var(--agent-card-bd-a))`,
      backgroundColor: `hsl(${hue} var(--agent-card-bg-s) var(--agent-card-bg-l))`,
    },
    edge: {
      borderColor: `hsl(${hue} var(--agent-edge-bd-s) var(--agent-edge-bd-l) / var(--agent-edge-bd-a))`,
      backgroundColor: `hsl(${hue} var(--agent-edge-bg-s) var(--agent-edge-bg-l) / var(--agent-edge-bg-a))`,
    },
    tag: {
      backgroundColor: `hsl(${hue} var(--agent-tag-bg-s) var(--agent-tag-bg-l) / var(--agent-tag-bg-a))`,
      color: `hsl(${hue} var(--agent-tag-fg-s) var(--agent-tag-fg-l))`,
    },
  };
}

/** 模型徽标：单行截断，超长用原生 title 揭示全文（不允许撑破卡片）。 */
export function ModelBadge({ model, className }: { model?: string | null; className?: string }) {
  const label = model?.trim();
  if (!label) return null;
  return (
    <span
      title={label}
      className={cn(
        'inline-block min-w-0 shrink truncate rounded bg-edge/[0.08] px-1 py-px font-mono text-10 text-neutral-400',
        className ?? 'max-w-[9rem]',
      )}
    >
      {label}
    </span>
  );
}

/** 子 agent 身份 tag（Bot 图标 + 类型 + 名称 + 短 id）：名称来自会话活动
 *  （description）；超长省略，仅溢出时悬停/点按看完整。 */
export function AgentTag({
  agentId,
  agentType,
  name,
}: {
  agentId: string;
  agentType?: string;
  name?: string;
}) {
  const t = useT();
  const tone = agentToneOf(agentId);
  const typeLabel = agentType?.trim() ?? '';
  const nameLabel = name?.trim() ?? '';
  const primary = nameLabel || typeLabel || t('tasks.subagent');
  const typePrefix = nameLabel && typeLabel ? typeLabel : '';
  const full = [t('tasks.subagent'), typeLabel, nameLabel, agentId].filter(Boolean).join(' · ');
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    const sync = (): void => setClipped(el.scrollWidth > el.clientWidth + 1);
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [primary, typePrefix]);
  return (
    <Tooltip label={clipped ? full : ''} tap className="min-w-0 max-w-full shrink">
      <span
        className="inline-flex min-w-0 max-w-full shrink items-center gap-1 rounded px-1 py-px text-10 font-medium"
        style={tone.tag}
      >
        <Bot className="h-2.5 w-2.5 shrink-0" />
        {typePrefix && (
          <>
            <span className="max-w-[6rem] shrink-0 truncate">{typePrefix}</span>
            <span className="shrink-0 opacity-50">·</span>
          </>
        )}
        <span ref={labelRef} className="min-w-0 truncate">
          {primary}
        </span>
        <span className="shrink-0 opacity-50">·</span>
        <span className="shrink-0 font-mono opacity-70">{agentId.slice(0, 8)}</span>
      </span>
    </Tooltip>
  );
}


/** 触屏双击开菜单的两枚门槛：两击须落在同一条气泡、间隔不超过 DOUBLE_TAP_MS；
 *  位移超过 TAP_SLOP 就当是滚动，这一击不算轻点。 */
/** 触屏双击开菜单的两枚门槛：两击须落在同一条气泡、间隔不超过 DOUBLE_TAP_MS；
 *  位移超过 TAP_SLOP 就当是滚动，这一击不算轻点。 */
export const DOUBLE_TAP_MS = 300;
export const TAP_SLOP = 8;

/** 弹出菜单两副面孔：气泡右键（进多选）/ 底栏分享图片（复制 | 下载），都挂在
 *  body 上按视口坐标定位。 */
export type ConvMenu =
  | { kind: 'bubble'; x: number; y: number; key: string }
  /** 分享菜单像 select 一样择向：下方放得下就向下弹（`top` 贴按钮底），否则向上弹
   *  （`bottom` 贴按钮顶）；`right` 恒对齐按钮右沿——不拿菜单的宽高去猜，少一项
   *  多一项都不会错位。箭头按 `up` 指向菜单。 */
  | { kind: 'share'; right: number; top?: number; bottom?: number; up: boolean };

/** 引用格式智能判据：多行或长文 = 代码块，单行短文 = 行内代码。浮动按钮
 *  （桌面+移动共用一枚）按它替用户选格式；右键菜单两项分开摆不判这个。 */
export function quoteIsBlock(text: string): boolean {
  return text.includes('\n') || text.length > 40;
}

/** 把选中文字包成引用文本：行内 = 反引号一对 + 尾随空格；代码块 = ``` 围栏
 *  独立成行 + 尾随换行（宿主 markdown 渲染器认这个）。 */
export function quoteWrap(text: string, block: boolean): string {
  if (!block) return `\`${text}\` `;
  return `\`\`\`\n${text}\n\`\`\`\n`;
}

export const MENU_W = 168;
/** 菜单高度上限（分享菜单至多五项，有 Web Share 才加「分享」）：只用于向上定位
 *  与下沿夹取，略大无害。 */
export const MENU_H = 132;

/** 设置页「当前使用」的自定义头；读不到设置就当没有（导出不该被设置面挡住）。 */
export async function activeHtmlHead(): Promise<string | null> {
  try {
    const { settings } = await api.getDaemonSettings();
    const cfg = settings.htmlExport;
    if (!cfg?.activeId) return null;
    return cfg.profiles.find((p) => p.id === cfg.activeId)?.head ?? null;
  } catch {
    return null;
  }
}

/** 上传件 → data URL（单页导出要内联）；取不到即 null，调用方写占位文本。 */
export async function imageDataUrl(id: string): Promise<string | null> {
  try {
    const res = await fetch(`${API_BASE}/images/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** 进图片的条目：正文原样全量（气泡里收着的也照全文；剥运输装饰是展示层的事，
 *  这里就是气泡里那串文本）。压缩分隔不是对话内容，不进图。气泡上的那几枚 tag
 *  （weave 来源 / 发送方 / 计划）照面板带过去——出图与窗口看到的是同一件事。 */
export const toImageEntries = (entries: readonly ConvEntry[], planLabel: string): ConvImageEntry[] =>
  entries
    .filter((e) => e.role !== 'compaction')
    .map((e) => {
      const tags: ConvImageTag[] = [];
      if (e.role === 'user' && e.fromWeave === true) tags.push({ kind: 'weave', text: 'weave' });
      if (isRemotePrompt(e)) tags.push({ kind: 'name', text: e.fromName! });
      if (e.plan === true) tags.push({ kind: 'plan', text: planLabel });
      const imageAttachments = (e.attachments ?? [])
        .filter(isImageUpload)
        .map((a) => ({ id: a.id, name: a.name }));
      return {
        role: e.role as ConvImageEntry['role'],
        at: e.at,
        // 渲染块引用行在分享图里是乱码，剥行保文（与 HTML 导出同口径）
        text: stripVisualizeRefs(e.text),
        ...(tags.length > 0 ? { tags } : {}),
        ...(imageAttachments.length > 0 ? { imageAttachments } : {}),
        ...(e.pipe !== undefined ? { viaWeave: true } : {}),
        ...(e.failed === true ? { failed: true } : {}),
      };
    });

/** 弹窗尺寸：宽度跟屏幕走（宽屏优先，窄屏交给 `w-full` 类），拖角可改并记住；
 *  高度缺省 0 = 不设行内高度，沿用 h-[70%] 类（父容器 inset-0 蒙版有确定高，
 *  显式 dvh 在根 zoom 下被二次放大——见 index.css #root 注）。 */
export type ConvSize = { w: number; h: number };
export const CONV_SIZE_KEY = 'weave:conv-size';
/** 浮窗位置（相对居中位的位移）：拖标题栏挪过就记住，下次开在同一处。 */
export const CONV_POS_KEY = 'weave:conv-pos';
const SIZE_MIN = { w: 320, h: 220 };

export const clampConvSize = (w: number, h: number): ConvSize => ({
  w: Math.min(Math.max(Math.round(w), SIZE_MIN.w), Math.max(SIZE_MIN.w + 40, innerWidth - 32)),
  h:
    h > 0
      ? Math.min(Math.max(Math.round(h), SIZE_MIN.h), Math.max(SIZE_MIN.h + 40, innerHeight - 32))
      : 0,
});

/** 默认宽 = 视口 62%、高 = 蒙版 70%（h-[70%] 类），1100px 封顶（宽屏优先但不铺满整屏）。 */
export const defaultConvSize = (): ConvSize =>
  clampConvSize(Math.min(1100, Math.round(innerWidth * 0.62)), 0);

export function loadConvSize(): ConvSize {
  try {
    const raw = JSON.parse(localStorage.getItem(CONV_SIZE_KEY) ?? 'null') as ConvSize | null;
    if (!raw || typeof raw.w !== 'number' || typeof raw.h !== 'number') return defaultConvSize();
    return clampConvSize(raw.w, raw.h);
  } catch {
    return defaultConvSize();
  }
}

/** 记住的浮窗位移（相对居中位）；越界由挂载后的 clampPos 再收一次。 */
export function loadConvPos(): { x: number; y: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(CONV_POS_KEY) ?? 'null') as {
      x?: unknown;
      y?: unknown;
    } | null;
    if (typeof raw?.x === 'number' && typeof raw?.y === 'number') return { x: raw.x, y: raw.y };
  } catch {
    // 坏值就当没记过
  }
  return { x: 0, y: 0 };
}

/** 多选态气泡旁的勾选框（点击面是整个气泡，这里只显示状态）。
 *  位置贴在气泡的「内容那一侧」的上沿：自己发的在气泡左边、回复在气泡右边
 *  （两类气泡的正文都朝中间流），`self-start` 让它在底部对齐的行里仍贴顶。 */
/** 多选态气泡旁的勾选框（点击面是整个气泡，这里只显示状态）。
 *  位置贴在气泡的「内容那一侧」的上沿：自己发的在气泡左边、回复在气泡右边
 *  （两类气泡的正文都朝中间流），`self-start` 让它在底部对齐的行里仍贴顶。 */
export function CheckBox({ on, className }: { on: boolean; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center self-start rounded border',
        on ? 'border-blue-400 bg-blue-500 text-white' : 'border-neutral-600 bg-neutral-900',
        className,
      )}
    >
      {on && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
    </span>
  );
}

/**
 * 生成中那一行：只摆**最新**那条事件摘要（同事件链卡片口径）。新事件一到就换
 * 一条——`key` 变即重挂，新的从下面滚进来（keyframes 见 index.css 的
 * `weave-ticker-in`），于是一轮里这行一直在往上滚。
 */
export function EventTicker({ text }: { text: string }) {
  return (
    <span className="relative min-w-0 flex-1 overflow-hidden">
      <span key={text} className="weave-ticker-in block truncate whitespace-nowrap">
        {text}
      </span>
    </span>
  );
}

/** 跑马灯恒定线速度（px/s）+ 最短时长兜底（短超出也有一拍可读的节奏）。 */
const MARQUEE_SPEED = 24;
const MARQUEE_MIN_S = 4;

/**
 * 活动行跑马灯：文字超宽时横向来回滚动（像子弹条）、放得下就静止。
 * 量一次 `scrollWidth` 得出超出量，塞进 `--marquee-dist`——动画只滚超出那截，
 * 不做整屏空滚；**时长按超出量算**（恒定速度，长命令不加速）；超宽与否随文本
 * 与容器宽变（活动名是活文本），ResizeObserver 跟重算。
 */
export function MarqueeText({
  text,
  className,
  grow = true,
}: {
  text: string;
  className?: string;
  /** false = 不占满整行（flex-1 换收缩宽度）：后续元素贴着文字排，路径短时不再被推到最右。 */
  grow?: boolean;
}) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [dist, setDist] = useState(0);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const inner = textRef.current;
    if (!box || !inner || typeof ResizeObserver === 'undefined') return;
    const sync = () => setDist(Math.max(0, inner.scrollWidth - box.clientWidth));
    const ro = new ResizeObserver(sync);
    ro.observe(box);
    ro.observe(inner);
    sync();
    return () => ro.disconnect();
  }, [text]);
  return (
    <span ref={boxRef} className={cn('relative min-w-0 overflow-hidden', grow && 'flex-1', className)}>
      <span
        ref={textRef}
        className={cn('block whitespace-nowrap', dist > 0 && 'weave-marquee-run')}
        style={
          dist > 0
            ? ({
                '--marquee-dist': `${dist + 8}px`,
                animationDuration: `${Math.max(MARQUEE_MIN_S, (dist + 8) / MARQUEE_SPEED)}s`,
              } as React.CSSProperties)
            : undefined
        }
      >
        {text}
      </span>
    </span>
  );
}

/** 折叠态的高度 ≈ 三行正文（`text-xs leading-relaxed` 19.5px/行）。 */
const CLAMP_Y = '3.75rem';
/** 收起门槛：不足六行不收——短回复（几句话的答案）本来一眼看得完，收起来只是
 *  多点一下，还把「这几行就完了」变成「后面是不是还有」。 */
const CLAMP_MIN_PX = 6 * 19.5;
/** 收起时的底部渐隐：用遮罩而不是盖一层底色——气泡底色半透明，叠色在亮/暗两
 *  套主题下都露馅。 */
const CLAMP_FADE = {
  WebkitMaskImage: `linear-gradient(to bottom, #000 55%, transparent 100%)`,
  maskImage: `linear-gradient(to bottom, #000 55%, transparent 100%)`,
};
/** 底部按钮出视口多少才把收起入口挪到顶部；回滚时同一段缓冲带避免边界抖动。 */
const TOGGLE_ROOT_MARGIN = '32px 0px';

/**
 * 可折叠的回复正文：收起时只留三行、底部渐隐。**只有那枚箭头能收/展**——正文
 * 自己一概不接点击（点一下就收会把「拖选复制」变成赌运气：慢机上一个 pointerup
 * 落偏就把气泡收了）。**超过六行才收**——短回复不该出现渐变或箭头，故量一次
 * `scrollHeight`；这一量在收起态（照报整段高度）与展开态（就是内容高度）下同样有效，
 * 展开中的最新那条因此也能收。展开过再收起仍认旧账（`tall` 只涨不落），否则一点开
 * 就丢掉「这条能收」的记忆、收不回去了。**折叠只是气泡里的排版**：复制/导出/分享
 * 图片一律取条目原文，收着的也照全文给出去。
 */
export function Collapsible({
  text,
  open,
  onToggle,
  disabled,
  centerShift = 0,
  children,
}: {
  text: string;
  open: boolean;
  onToggle: () => void;
  disabled: boolean;
  /** 收起按钮的水平位移（px）：叠层顶卡为左侧牌堆边让了 padding，按钮要按
   *  外层气泡中心对齐，才和普通气泡的收起按钮在同一条竖线上。 */
  centerShift?: number;
  children: React.ReactNode;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLButtonElement | null>(null);
  // 收起态首帧就按折叠高度占位：虚拟窗口挂载时若先按全文高度渲染再收起，行高测量会来回振荡。
  const [tall, setTall] = useState(!open);
  const [bottomOut, setBottomOut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = (): void => {
      // 双向跟真：scrollHeight 在收起态（maxHeight 裁剪）下照报整段高度，
      // 所以量小了就摘箭头是安全的。旧版只涨不落——首帧/流式中途/宽度变化
      // 的任何一拍瞬时超高，都把短气泡的箭头永久锁死（2026-12-04 用户实测）。
      setTall(el.scrollHeight > CLAMP_MIN_PX);
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, open]);
  useEffect(() => {
    if (!open || !tall || disabled) {
      setBottomOut(false);
      return;
    }
    const btn = bottomRef.current;
    if (!btn || typeof IntersectionObserver === 'undefined') {
      setBottomOut(false);
      return;
    }
    const root = btn.closest<HTMLElement>(`[${CONV_SCROLLER_ATTR}]`);
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry) setBottomOut(!entry.isIntersecting);
      },
      { root, rootMargin: TOGGLE_ROOT_MARGIN, threshold: 0 },
    );
    io.observe(btn);
    return () => io.disconnect();
  }, [open, tall, disabled]);
  const toggleClass = cn(
    'mx-auto flex h-3.5 w-7 items-center justify-center rounded-full py-0',
    'border border-edge/[0.08] bg-neutral-900/80 text-neutral-500 hover:text-neutral-300',
  );
  const toggleStyle = centerShift ? { transform: `translateX(${centerShift}px)` } : undefined;
  return (
    <div className="relative">
      {/* 浮在正文上沿，不占行高；略压头部下沿但不挡翻页按钮 */}
      {open && tall && !disabled && bottomOut && (
        <button
          type="button"
          aria-label={t('tasks.convFold')}
          onClick={onToggle}
          style={toggleStyle}
          className={cn(toggleClass, 'absolute inset-x-0 -top-1.5 z-10')}
        >
          <ChevronDown className="h-2.5 w-2.5 rotate-180" />
        </button>
      )}
      <div
        ref={ref}
        style={!open && tall ? { maxHeight: CLAMP_Y, overflow: 'hidden', ...CLAMP_FADE } : undefined}
      >
        {children}
      </div>
      {/* 收/展的唯一入口：贴气泡底边居中的这枚箭头（它自己不被遮罩）。正文不接点击，
          拖选复制因此永远安全。 */}
      {tall && !disabled && (
        <button
          ref={bottomRef}
          type="button"
          aria-label={t(open ? 'tasks.convFold' : 'tasks.convUnfold')}
          onClick={onToggle}
          style={toggleStyle}
          className={cn(toggleClass, 'absolute inset-x-0 -bottom-1.5 z-10')}
        >
          {/* 收起态朝下（点开看全）、展开态朝上（收回去）。箭头不做任何动效：
              常驻的上下浮动在慢机上就是白烧的每帧合成，也不安分 */}
          <ChevronDown className={cn('h-2.5 w-2.5', open && 'rotate-180')} />
        </button>
      )}
    </div>
  );
}

/** 返回键收大图（hook 不能条件挂，包一层小组件；open 翻转时 effect 重挂）。 */
export function LightboxBackPop({ open, onClose }: { open: boolean; onClose: () => void }) {
  useBackPop(open, () => {
    onClose();
    return true;
  });
  return null;
}

/**
 * 气泡头部的「原始文本」切换：点它在**原气泡里**切到原样正文（不排 markdown、
 * 不出 chip、不切渲染块——渲染块引用行/图记号都按原文显示）。与富预览同属
 * 气泡正文形态，三态互斥（md / raw / rich，状态机在 ConvRowGate）。
 * `mlAuto` = 右侧没有别的按钮兜 ml-auto 时由它把按钮组推到行尾。
 */
export function RawTextButton({
  active,
  onToggle,
  mlAuto = false,
}: {
  active: boolean;
  onToggle: () => void;
  mlAuto?: boolean;
}) {
  const t = useT();
  return (
    <Tooltip label={t('tasks.convRaw')} className={cn(mlAuto && 'ml-auto')}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
        className={cn(
          'inline-flex shrink-0 items-center self-center rounded p-px transition-colors',
          active ? 'text-sky-400' : 'text-neutral-600 hover:text-neutral-400',
        )}
      >
        <MessageSquareText className="h-3 w-3" />
      </button>
    </Tooltip>
  );
}

/** 缩放档：滚轮每档 ×1.2，夹在 [1, 8]。回到 1 = 重置（位移一并归零）。 */
const ZOOM_STEP = 1.2;
const ZOOM_MIN = 1;
const ZOOM_MAX = 8;

/**
 * 大图预览（对话气泡缩略图/附件点击的全屏查看）：桌面滚轮缩放 + 拖拽平移 +
 * 双击放大/复位，移动端双指捏合缩放 + 单指拖拽，右上「重置」按钮一键回原位。
 * 缩放以图片中心为锚（transform-origin 缺省 center），平移用 translate——
 * 两者叠加在同一个 transform 里，任意顺序操作不打架。点遮罩/Esc/返回键收。
 */
export function ImageLightbox({
  src,
  alt,
  download,
  onClose,
}: {
  src: string;
  alt: string;
  download?: { url: string; name: string };
  onClose: () => void;
}) {
  const t = useT();
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  /** 拖拽进行中的手势账（不进 render）：pointerId + 起点偏移。 */
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  /** 双指捏合的起始距离与起始倍率。 */
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>());

  const reset = useCallback((): void => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const zoomAt = (next: number): void => {
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
    setZoom(clamped);
    // 缩回 1 时位移一并归零（原位即完整图，位移无意义）
    if (clamped <= ZOOM_MIN) setOffset({ x: 0, y: 0 });
  };

  const onWheel = (e: React.WheelEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    zoomAt(zoom * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP));
  };

  const onPointerDown = (e: React.PointerEvent): void => {
    if (zoom <= 1) return;
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    drag.current = { pointerId: e.pointerId, x: e.clientX - offset.x, y: e.clientY - offset.y };
  };
  const onPointerMove = (e: React.PointerEvent): void => {
    const d = drag.current;
    if (d?.pointerId !== e.pointerId) return;
    setOffset({ x: e.clientX - d.x, y: e.clientY - d.y });
  };
  const onPointerUp = (e: React.PointerEvent): void => {
    if (drag.current?.pointerId === e.pointerId) drag.current = null;
  };

  // 触屏双指捏合：两指位记 Map，距离比 = 倍率比（pointer events 在部分安卓
  // WebView 上双指只发一指，touch events 全平台稳）。
  const onTouchStart = (e: React.TouchEvent): void => {
    const list = e.touches;
    if (list.length !== 2) return;
    touches.current.clear();
    for (let i = 0; i < 2; i++)
      touches.current.set(list[i]!.identifier, { x: list[i]!.clientX, y: list[i]!.clientY });
    const [a, b] = [...touches.current.values()];
    pinch.current = { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y), zoom };
    drag.current = null;
  };
  const onTouchMove = (e: React.TouchEvent): void => {
    const p = pinch.current;
    if (!p || e.touches.length !== 2) return;
    for (let i = 0; i < 2; i++) {
      const t2 = e.touches[i]!;
      if (touches.current.has(t2.identifier))
        touches.current.set(t2.identifier, { x: t2.clientX, y: t2.clientY });
    }
    const [a, b] = [...touches.current.values()];
    if (!a || !b) return;
    zoomAt(p.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / p.dist));
  };
  const onTouchEnd = (): void => {
    pinch.current = null;
    touches.current.clear();
  };

  const onDoubleClick = (): void => {
    if (zoom > 1) reset();
    else zoomAt(2.5);
  };

  return (
    <Overlay
      open
      onClose={onClose}
      dismissible={false}
      backdrop={false}
      zIndex={70}
      containerClassName="inset-0 z-[70]"
      className="contents"
    >
      <div
        className="absolute inset-0 flex items-center justify-center bg-black/70 p-6"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        onWheel={onWheel}
      >
      {/* 按钮行/倍率读数必须压在图上方：img 在 DOM 序后到，放大（transform 合成
          层）后会把不带 z-index 的先到兄弟盖住。 */}
      <div className="absolute right-4 top-4 z-10 flex items-center gap-1.5">
        {download && (
          <DownloadButton
            url={download.url}
            name={download.name}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-edge/[0.15] bg-neutral-900 p-0 text-neutral-300 hover:bg-neutral-900 hover:text-neutral-100"
          />
        )}
        {zoom > 1.001 && (
          <Tooltip label={t('tasks.msgImageReset')}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                reset();
              }}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-edge/[0.15] bg-neutral-900 text-neutral-300 hover:text-neutral-100"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
          </Tooltip>
        )}
        <Tooltip label={t('tasks.msgImagePreview')}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-edge/[0.15] bg-neutral-900 text-neutral-300 hover:text-neutral-100"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
      <div className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full bg-neutral-900/80 px-2 py-0.5 text-10 tabular-nums text-neutral-400">
        {Math.round(zoom * 100)}%
      </div>
      <img
        src={src}
        alt={alt}
        draggable={false}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={onDoubleClick}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
          transition: drag.current == null && pinch.current == null ? 'transform 120ms ease-out' : 'none',
          touchAction: 'none',
        }}
        className="max-h-full max-w-full select-none rounded-lg border border-edge/[0.12] object-contain"
      />
      </div>
    </Overlay>
  );
}
