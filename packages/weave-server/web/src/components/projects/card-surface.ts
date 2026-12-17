import { cn } from '@/lib/utils';

/** 列表卡片（项目卡 / 全局管理卡共用）：聚焦只换卡片底色，不上边框、不闪。 */
export function cardSurfaceClass(active: boolean): string {
  return cn(
    'rounded-xl border transition-colors duration-200 border-edge/[0.06]',
    active ? 'bg-neutral-800/60' : 'bg-neutral-900/50 hover:border-edge/[0.10]',
  );
}
