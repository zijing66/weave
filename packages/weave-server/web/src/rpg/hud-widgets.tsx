import { useEffect, useMemo, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { useIsCoarsePointer } from '@/lib/use-media-query';
import { Overlay } from '@/components/ui/overlay';
import { RpgBootBar } from './PixelScene';
import { ClockWidget } from './hud';
import { GodSprite } from './CharacterSprite';
import { useRpgData } from './use-rpg-data';
import { useRateSeries } from './use-rate';

/** 启动装载浮层（对齐首屏 BootSplash 时序）：满格 → 淡出 → 卸载；失败不过
 *  done、停重在浮层里的重试按钮。chunk 下载期由 App 侧 RpgChunkFallback
 *  先盖一层，模块挂载后这里无缝接棒。 */
export function RpgBootSplash({ done }: { done: boolean }) {
  const [phase, setPhase] = useState<'show' | 'exit' | 'gone'>('show');
  useEffect(() => {
    if (!done || phase === 'gone') return;
    if (phase === 'show') {
      const timer = window.setTimeout(() => setPhase('exit'), 0);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setTimeout(() => setPhase('gone'), 320);
    return () => window.clearTimeout(timer);
  }, [done, phase]);
  if (phase === 'gone') return null;
  return (
    <Overlay
      open
      onClose={() => {}}
      dismissible={false}
      backdrop={false}
      zIndex={80}
      containerClassName={
        'rpg-boot-overlay inset-0 z-[80] flex flex-col items-center justify-center ' +
        (phase === 'exit' ? 'rpg-boot-overlay-exit' : 'rpg-boot-overlay-enter')
      }
      className="contents"
    >
      <div role="status" aria-live="polite" className="flex flex-col items-center justify-center">
        <RpgBootBar />
      </div>
    </Overlay>
  );
}

/** 时钟位（G2.5 三件套之外的一格）：右上角 = 时钟 + 事件速率 + 在跑会话数——
 *  rate 走 dashboard 缓存（读不到不摆）、在跑数 = 状态总线派生。 */
export function ClockRateBadge() {
  const data = useRpgData();
  const { rate } = useRateSeries();
  const runningCount = useMemo(() => {
    let n = 0;
    for (const s of data.sessions ?? []) {
      const st = data.statuses.get(s.sessionId);
      if (st === 'running' || st === 'compacting') n++;
    }
    return data.sessions == null ? null : n;
  }, [data.sessions, data.statuses]);
  return <ClockWidget rate={rate} runningCount={runningCount} />;
}

/** 快捷键提示（G2.6 规格行，挂在左上徽章下一行；触屏无键盘不摆）。 */
export function SceneHotkeysHint() {
  const t = useT();
  const coarse = useIsCoarsePointer();
  if (coarse) return null;
  return (
    <span className="whitespace-nowrap text-[10px] text-[var(--w-text-dim)]">
      {t('rpg.sceneHotkeys')}
    </span>
  );
}

/** 常驻上帝条：横向半透明 HUD（与 DetailHud 同款表面），化身头像 + 名 + 指引。 */
export function GodHudStrip() {
  const t = useT();
  return (
    <div className="rpg-hud-face pointer-events-auto absolute inset-x-2 bottom-2 z-20 flex items-center gap-3 px-3 py-2 shadow-xl">
      <div className="h-10 w-8 shrink-0">
        <GodSprite size={0.75} />
      </div>
      <div className="min-w-0">
        <div className="truncate text-xs text-[#d7d1c6]">{t('rpg.godAvatar')}</div>
        <div className="truncate text-[10px] text-[var(--w-text-dim)]">{t('rpg.godHudHint')}</div>
      </div>
    </div>
  );
}
