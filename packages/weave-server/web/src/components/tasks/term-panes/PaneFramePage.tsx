import { PopupWindowPage } from '@/components/popup/compose/PopupWindowPage';

/** 独立路由 /pane-frame：会话弹窗 / 终端弹窗共用壳，按记录 kind 渲染。 */
export function PaneFramePage() {
  return <PopupWindowPage />;
}
