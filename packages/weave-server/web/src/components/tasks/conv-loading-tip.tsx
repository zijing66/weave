import { useMemo } from 'react';
import { Loader2 } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { pickTip } from '@/lib/tips';

/** 加载蒙版中央的毛玻璃文字区：加载中 + tips 两行。挂载即取一条（切会话
 *  逐次换条），揭幕即卸载。neutral-800 底（与回复气泡 neutral-900、蒙版都
 *  差一档）+ backdrop-blur。内外双层渐隐（用户裁决 2026-12-07）：内层 mask
 *  只戴在背景层上（文字层不戴，字不糊），四边在盒边前衰减到零；外层 halo 渐到
 *  **蒙版同色**（neutral-950/40）接住内层边缘。文字区自身 pointer-events-none，
 *  手势落回蒙版拦截层。 */
export function ConvLoadingTip() {
  const t = useT();
  const tip = useMemo(() => pickTip('conv'), []);
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="relative max-w-[min(90%,480px)]">
        {/* 外渐变：同轴 halo，渐到蒙版色本身（neutral-950/40）——与蒙版在
            过渡带同色相融，接住内层边缘、无环 */}
        <div
          aria-hidden
          className="absolute -inset-10"
          style={{
            background: 'rgb(var(--w-neutral-950) / 0.4)',
            maskImage:
              'linear-gradient(to right, transparent 0, black 40px, black calc(100% - 40px), transparent 100%), linear-gradient(to bottom, transparent 0, black 40px, black calc(100% - 40px), transparent 100%)',
            WebkitMaskImage:
              'linear-gradient(to right, transparent 0, black 40px, black calc(100% - 40px), transparent 100%), linear-gradient(to bottom, transparent 0, black 40px, black calc(100% - 40px), transparent 100%)',
            maskComposite: 'intersect',
            WebkitMaskComposite: 'source-in',
          }}
        />
        {/* 内渐变：背景层单独戴 mask（四边渐隐到零，盒边无痕）；文字层在外层
            不受 mask 影响，保持清晰 */}
        <div className="relative px-10 py-4 text-center">
          <div
            aria-hidden
            className="absolute inset-0 rounded-lg"
            style={{
              background: 'rgb(var(--w-neutral-800) / 0.82)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              maskImage:
                'linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%), linear-gradient(to bottom, transparent 0, black 14px, black calc(100% - 14px), transparent 100%)',
              WebkitMaskImage:
                'linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%), linear-gradient(to bottom, transparent 0, black 14px, black calc(100% - 14px), transparent 100%)',
              maskComposite: 'intersect',
              WebkitMaskComposite: 'source-in',
            }}
          />
          <div className="relative">
            <div className="flex items-center justify-center gap-1.5 text-xs text-neutral-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t('hooks.loading')}
            </div>
            <p className="mt-2 text-11 leading-4 text-neutral-400">
              {t('tips.prefix')}：{t(tip.key)}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
