import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/lib/use-media-query';
import { useT } from '@/i18n/I18nProvider';
import { WeaveLogo } from '@/components/WeaveLogo';
import { nextTip } from '@/lib/tips';
import { Overlay } from '@/components/ui/overlay';

/** 至少亮两秒（用户裁决 2026-12-06：避免一闪而过，tips 也得来得及读）——
 *  `ready` 来得再快也亮满这段；四段动效一遍约 1.3s，第二遍走到一半淡出。 */
const MIN_SHOW_MS = 2000;
/** 减少动效偏好下没有动画可看，别让人白等。 */
const MIN_SHOW_REDUCED_MS = 250;
/** 淡出时长，须与 index.css 的 `boot-fade-out` 一致。 */
const EXIT_MS = 320;
/** tips 轮播间隔：与登录页同节奏（长加载时能多看几条）。 */
const TIP_ROTATE_MS = 6000;

/**
 * 首屏启动页：认证探测 + 首份数据就位之前铺满整屏，只演化那个四段动效标
 * （连接 → 交织 → 形成 → 展现，字标底下的流光就是等待后端的不确定进度）。
 *
 * `progress`（0~1）与 `stageLabel` 是调用方给的确定性进度：logo 下方一条细
 * 进度条按阶段推进，阶段文案只作功能描述、不透接口细节。时序与数据解耦：
 * 自己吃掉「最短曝光」与淡出，调用方只回答 `ready` 与否——
 * 所以它可以在认证还没探测出来时就挂上，一路不断档地活到 Dashboard 首帧。
 * `reduced` 只关动画、不改变「就位后消失」的语义。
 */
export function BootSplash({
  ready,
  progress,
  stageLabel,
  done,
  total,
}: {
  ready: boolean;
  progress: number;
  stageLabel: string;
  /** 已响应接口数 / 首屏接口总数：跟在阶段文字后面的真实计数。 */
  done: number;
  total: number;
}) {
  const t = useT();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [phase, setPhase] = useState<'show' | 'exit' | 'gone'>('show');
  const mountedAt = useRef(performance.now());
  // 轮播 tips（登录页同款 nextTip）：挂载取一条，6s 换一条——快速加载只看到
  // 首条（同旧行为），卡住久时能多看几条不干等
  const [tip, setTip] = useState(() => nextTip('boot'));
  useEffect(() => {
    const timer = setInterval(() => setTip(nextTip('boot')), TIP_ROTATE_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!ready || phase !== 'show') return;
    const min = reduced ? MIN_SHOW_REDUCED_MS : MIN_SHOW_MS;
    const wait = Math.max(0, min - (performance.now() - mountedAt.current));
    const timer = setTimeout(() => setPhase('exit'), wait);
    return () => clearTimeout(timer);
  }, [ready, phase, reduced]);

  useEffect(() => {
    if (phase !== 'exit') return;
    const timer = setTimeout(() => setPhase('gone'), EXIT_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  if (phase === 'gone') return null;
  return (
    <Overlay
      open
      onClose={() => {}}
      dismissible={false}
      backdrop={false}
      zIndex={80}
      containerClassName={cn(
        'boot-splash inset-0 z-[80] flex flex-col items-center justify-center',
        phase === 'exit' ? 'boot-splash-exit' : 'boot-splash-enter',
      )}
      className="contents"
    >
      <div
        role="status"
        aria-live="polite"
        aria-label={t('app.booting')}
        className="flex flex-col items-center justify-center"
      >
        <WeaveLogo animated={!reduced} className="h-10 w-auto" />
        {/* 进度条总长与「logo+字标」同宽（h-10 的 logo 宽约 160px）；轨道双主题可见：深色白雾、浅色墨色雾 */}
        <div className="mt-3 h-1 w-[160px] overflow-hidden rounded-full bg-neutral-500/25 ring-1 ring-inset ring-neutral-500/15">
          <div
            className="boot-bar-fill h-full rounded-full transition-[width] duration-500 ease-mac"
            style={{ width: `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%` }}
          />
        </div>
        {/* key = 文案：阶段切换时重挂载，淡入动效重放一拍；右侧 = 已响应接口数 / 总数 */}
        <p key={stageLabel} className="boot-stage-label mt-2 text-11 text-neutral-500">
          {stageLabel} · {done}/{total}
        </p>
        {/* key = 文案：换条时重放淡入（登录页同款节奏） */}
        <p
          key={tip.key}
          className="boot-stage-label mt-3 max-w-[92%] px-4 text-center text-11 text-neutral-500"
        >
          {t('tips.prefix')}：{t(tip.key)}
        </p>
      </div>
    </Overlay>
  );
}
