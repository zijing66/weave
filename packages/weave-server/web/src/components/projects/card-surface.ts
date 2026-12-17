import { cn } from '@/lib/utils';

/** 列表卡片（项目卡 / 全局管理卡共用）：选中与悬停边框同一套表面。 */
export function cardSurfaceClass(active: boolean): string {
  return cn(
    'rounded-xl border transition-colors duration-200',
    active
      ? 'border-edge/[0.14] bg-neutral-800/60'
      : 'border-edge/[0.06] bg-neutral-900/50 hover:border-edge/[0.10]',
  );
}
