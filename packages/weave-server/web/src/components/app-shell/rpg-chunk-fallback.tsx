import { useT } from '@/i18n/I18nProvider';
import { Overlay } from '@/components/ui/overlay';

/**
 * RPG chunk 下载期的全屏装载面（G2.6 收尾 + 参考首屏 BootSplash 口径）：此前
 * Suspense fallback 为 null——首次进 /rpg 那拍世界模块在下载、主区整屏空白，
 * 用户看到「没有任何加载指示」。与 BootSplash 分工：这里只盖 chunk 下载，
 * 模块挂载后交给 RpgView 内部的六格启动浮层（真实请求计数与失败重试在那边）。
 * 样式走 RPG 深底 + 像素格脉动（rpg-chunk-fallback），无 min-show——缓存命中
 * 时只是一闪，不做戏。
 */
export function RpgChunkFallback() {
  const t = useT();
  return (
    <Overlay
      open
      onClose={() => {}}
      dismissible={false}
      backdrop={false}
      zIndex={80}
      containerClassName="rpg-chunk-fallback inset-0 z-[80] flex flex-col items-center justify-center"
      className="contents"
    >
      <div
        role="status"
        aria-label={t('rpg.chunkLoading')}
        className="flex flex-col items-center justify-center"
      >
        <div className="rpg-chunk-cells" aria-hidden>
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} style={{ animationDelay: `${i * 120}ms` }} />
          ))}
        </div>
        <p className="mt-3 text-[11px] text-[var(--w-text-dim)]">{t('rpg.chunkLoading')}</p>
      </div>
    </Overlay>
  );
}
