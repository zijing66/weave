/**
 * 桌面宠物页（pet.html 独立入口，WebView2 壳加载，不进 React 树）。
 *
 * 职责三件：精灵动画（sprite.ts 契约驱动）、全局聚合状态机（待答 > 失败 >
 * 运行中 > 刚完成 > 空闲——与任务面板同一判据源：/sessions + /hooks/dispatches +
 * /messaging/questions + 既有 hook 帧）、提醒气泡 + 系统通知（tag 与 dashboard
 * 三腿同值去重）。
 *
 * 认证与 dashboard 同一条会话 cookie（宿主 exe 首导航前种进独立 profile）；
 * SSE 走 lib/sse.ts 单例总线（2026-11-16 收敛：自建 EventSource 退役）——与
 * dashboard 消费同一份帧流、同一套心跳判活/断线补发/resync 语义，push 帧直接
 * 写状态（行级补丁），不再「帧只当重拉信号 + 15s 全量三连拉」两套对账节拍。
 * auth.ts 的登录探测 pet 自己先跑一次（sse.ts 的建连闸读它）。
 */

import { refreshAuth } from '@/lib/auth';
import { connectSse, dataSnapshot, fetchJson, refreshAll } from './data';
import { aggregate } from './aggregate';
import { applyAggregated } from './transition';
import { currentBusyAnimation, fitCanvas, initStage, loadSheet, setBusyAnimation, startLoop } from './stage';
import { setNotificationsEnabled, startBubblePruner } from './bubbles';
import { restorePetSize, SIZE_ORDER, type PetSize } from './controls';
import { initWindow } from './window';
import { initMenu } from './menu';

async function boot(): Promise<void> {
  fitCanvas();
  window.addEventListener('resize', fitCanvas);

  // 认证探测先行：lib/sse 的建连闸读 authState（dashboard 由 App 探，pet 自跑）。
  await refreshAuth();

  // 宠物选择：settings.pet.petId；资产列表里没有就回落第一只（都没有就空转）
  const [bundle, pets] = await Promise.all([
    fetchJson<{ settings?: { pet?: { petId?: string; notifications?: boolean; size?: string } } }>('/settings'),
    fetchJson<{ pets: Array<{ id: string; updatedAt: number; busyAnimation?: string }> }>('/pets'),
  ]);
  setNotificationsEnabled(bundle?.settings?.pet?.notifications ?? true);
  const sizeRaw = bundle?.settings?.pet?.size;
  if (sizeRaw && (SIZE_ORDER as readonly string[]).includes(sizeRaw)) restorePetSize(sizeRaw as PetSize);
  const wanted = bundle?.settings?.pet?.petId ?? 'weave-spider';
  const pet = pets?.pets.find((p) => p.id === wanted) ?? pets?.pets[0];
  if (pet) {
    setBusyAnimation(pet.busyAnimation === 'running' ? 'running' : 'review');
    await loadSheet(pet.id, pet.updatedAt);
  }

  await refreshAll();
  const recompute = (): void => {
    applyAggregated(aggregate({ ...dataSnapshot(), busyAnimation: currentBusyAnimation() }));
  };
  recompute();
  connectSse(recompute);

  // 聚合兜底节拍：无事件时「刚完成→idle」「运行痕迹过期」也要走到；顺带对账
  // ——问题清除不发帧（bus.ts：问题面只走 GET），最后一次 refreshAll 若在
  // 清除前落空，缓存的 questions 会把「等你回答」挂到下一条 hook 帧为止。
  window.setInterval(() => {
    void refreshAll().then(recompute);
  }, 15_000);

  // WebView2 对非激活窗的定时器节流可达分钟级：SSE 帧与 15s 节拍都可能整段
  // 睡过去，短暂挂起的问题整个错过窗口（实测「桌宠不提示问答」）。窗口一被
  // 看到/拿到焦点立刻对账一次——前台时节流不生效，这一拍必准时。
  const reconcile = (): void => {
    void refreshAll().then(recompute);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconcile();
  });
  window.addEventListener('focus', reconcile);

  startLoop();
}

initWindow();
initMenu();
initStage();
startBubblePruner();
void boot();
