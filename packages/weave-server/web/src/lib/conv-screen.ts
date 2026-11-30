import { useSyncExternalStore } from 'react';

/**
 * 对话是否占着屏幕右下角（`TasksPanel` 置位、`AiAssistant` 订阅）。
 *
 * 对话占住右下角时 AI 浮球搁那儿就是压住发送区（发送钮/键序下拉被盖点不开、
 * 无状态条时直接压输入框——2026-11-28 用户实测），故退场。两个置位源：
 * `<lg` 的整屏对话（TasksPanel）与浮窗/弹出对话（SessionMessages 自己置位——
 * 浮窗落在屏幕右下角，桌面三栏的嵌入右栏不在此列）。
 */
let open = false;
const listeners = new Set<() => void>();

/** 浮窗/弹出对话置位（pane 形态与浮窗都算——它们的 composer 贴右下角）。 */
export function setConvOverlayOpen(next: boolean): void {
  setConvScreenOpen(next);
}

export function setConvScreenOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}

export function convScreenOpen(): boolean {
  return open;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useConvScreenOpen(): boolean {
  return useSyncExternalStore(subscribe, convScreenOpen);
}
