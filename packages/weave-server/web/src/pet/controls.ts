/** 尺寸档、暂停与关闭（右键菜单与启动恢复共用）。 */

import { API_BASE } from './data';
import { postToHost } from './host';

export const SIZE_ORDER = ['small', 'medium', 'large'] as const;
export type PetSize = (typeof SIZE_ORDER)[number];
/** 尺寸档 → 窗像素（与 server PET_SIZE_PRESETS 镜像——web 不 import server 值）。 */
export const SIZE_PX: Record<PetSize, { w: number; h: number }> = {
  small: { w: 160, h: 192 },
  medium: { w: 200, h: 240 },
  large: { w: 280, h: 336 },
};
export const SIZE_ZH: Record<PetSize, string> = { small: '小', medium: '中', large: '大' };

let petSize: PetSize = 'small';
let paused = false;

export function currentPetSize(): PetSize {
  return petSize;
}

/** 启动恢复（只改内存档位，不回写 settings）。 */
export function restorePetSize(size: PetSize): void {
  petSize = size;
}

export function setSize(size: PetSize): void {
  petSize = size;
  const { w, h } = SIZE_PX[size];
  postToHost(`resize:${w}x${h}`);
  void fetch(`${API_BASE}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pet: { size } }),
  }).catch(() => {});
}

/** 关闭宠物：先落 settings（enabled=false）再发 close——顺序反了会被崩溃重启拉回来。 */
export function closePet(): void {
  void fetch(`${API_BASE}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pet: { enabled: false } }),
  })
    .catch(() => {})
    .finally(() => postToHost('close'));
}

export function isPaused(): boolean {
  return paused;
}

export function togglePause(): void {
  paused = !paused;
}
