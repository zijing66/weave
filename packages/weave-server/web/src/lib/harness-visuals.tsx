import { useId, type ComponentType } from 'react';
import { Asterisk, Loader2 } from 'lucide-react';
import type { Harness } from '@weavecode/core/harness';

/** Antigravity 官方标记「行星弧轨」剪影的路径（单色与彩色两形共用）。 */
const ANTIGRAVITY_PATH =
  'M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z';

/**
 * Antigravity 官方标记（antigravity.google/favicon.svg 的主形，蓝 #3186FF）：
 * 「行星弧轨」剪影。fill=currentColor 跟随运行/静默两态配色，官方蓝只做静态参考。
 */
function AntigravityMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 136 136" fill="currentColor" aria-hidden="true" className={className}>
      <g transform="translate(12 10)">
        <path d={ANTIGRAVITY_PATH} />
      </g>
    </svg>
  );
}

/**
 * Antigravity TUI 彩色标记（黄/橙/红 → 绿/青 → 蓝/紫渐变）：运行态卷闸门刷新用，
 * 静默态仍是单色 AntigravityMark。
 */
function AntigravityColorMark({ className }: { className?: string }) {
  const uid = useId().replace(/:/g, '');
  return (
    <svg viewBox="0 0 136 136" aria-hidden="true" className={className}>
      <defs>
        <linearGradient id={uid} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#f2a23a" />
          <stop offset="22%" stopColor="#ef5a3e" />
          <stop offset="45%" stopColor="#7cc251" />
          <stop offset="62%" stopColor="#43aeab" />
          <stop offset="80%" stopColor="#4a80ea" />
          <stop offset="100%" stopColor="#9c5b97" />
        </linearGradient>
      </defs>
      <g transform="translate(12 10)">
        <path fill={`url(#${uid})`} d={ANTIGRAVITY_PATH} />
      </g>
    </svg>
  );
}

/**
 * Codex 标记：OpenAI 官方结花印（Simple Icons 的 openai path，CC0），
 * fill=currentColor 跟随运行/静默两态配色。
 */
function CodexMark({ className }: { className?: string }) {
  return (
    // Simple Icons 的 path 满幅出血（字形占满 24×24），lucide/官方 favicon 两枚
    // 同行图标只占盒子的 ~60%——viewBox 外扩 4 收到 75%，三枚视觉重量对齐。
    <svg viewBox="-4 -4 32 32" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
    </svg>
  );
}

/** harness 展示资产（样式 / 图标 / 动效）——按 descriptor 的 `styleToken` 查表。 */
export interface HarnessVisual {
  /** AgentBadge 描边色板（border + bg + text）。 */
  badge: string;
  /** 会话卡片元信息斜角角标底色（随 harness；深浅主题均保持高对比）。 */
  corner: string;
  /** 来源徽标配色（日志/事件链）。 */
  source: string;
  /** 会话状态图标（lucide 图标，或本文件内的 harness 专属 SVG 标记）。 */
  icon: ComponentType<{ className?: string }>;
  /** 运行态彩色图标（可选；缺省沿用 icon 单色）。 */
  runningIcon?: ComponentType<{ className?: string }>;
  /** 图标运行态色。 */
  iconRunning: string;
  /** 图标静默态色。 */
  iconIdle: string;
  /** 运行态跑马灯动效类（index.css）。 */
  runAnimation: string;
  /** 运行态呼吸动效类（index.css，叠加在图标本体上——外层转、里层缩）。 */
  breatheAnimation: string;
}

export const HARNESS_VISUALS = {
  claude: {
    badge: 'border-orange-800/50 bg-orange-900/40 text-orange-300',
    corner: 'bg-orange-500',
    source: 'bg-orange-900/40 text-orange-300',
    icon: Asterisk,
    iconRunning: 'text-orange-400',
    iconIdle: 'text-orange-400/45',
    runAnimation: 'harness-run-claude',
    breatheAnimation: 'harness-breathe',
  },
  codex: {
    badge: 'border-cyan-800/50 bg-cyan-900/40 text-cyan-300',
    corner: 'bg-cyan-400',
    source: 'bg-cyan-900/40 text-cyan-300',
    icon: CodexMark,
    iconRunning: 'text-cyan-400',
    iconIdle: 'text-cyan-400/45',
    runAnimation: 'harness-run-codex',
    breatheAnimation: 'harness-breathe',
  },
  antigravity: {
    badge: 'border-blue-800/50 bg-blue-900/40 text-blue-300',
    corner: 'bg-blue-500',
    source: 'bg-blue-900/40 text-blue-300',
    icon: AntigravityMark,
    runningIcon: AntigravityColorMark,
    iconRunning: 'text-blue-400',
    iconIdle: 'text-blue-400/45',
    runAnimation: 'harness-run-antigravity',
    breatheAnimation: '',
  },
} satisfies Record<Harness, HarnessVisual>;

/** 未知 styleToken 的通用降级（中性色、通用 spinner）。 */
export const HARNESS_VISUAL_FALLBACK: HarnessVisual = {
  badge: 'border-neutral-700/50 bg-neutral-800/40 text-neutral-300',
  corner: 'bg-neutral-400',
  source: 'bg-neutral-800 text-neutral-400',
  icon: Loader2,
  iconRunning: 'text-orange-400',
  iconIdle: 'text-neutral-500',
  runAnimation: 'animate-spin',
  breatheAnimation: '',
};

export function visualOf(styleToken: string | null | undefined): HarnessVisual {
  if (styleToken && styleToken in HARNESS_VISUALS) {
    return HARNESS_VISUALS[styleToken as Harness];
  }
  return HARNESS_VISUAL_FALLBACK;
}
