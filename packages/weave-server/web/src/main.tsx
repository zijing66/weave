import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { I18nProvider } from './i18n/I18nProvider';
import { SessionStatusProvider } from './components/tasks/session-status-store';
import { ToastProvider } from './components/Toast';
import './index.css';

// 数据层（TanStack Query，试点起步、逐域并入）：刷新只走明确信号（SSE 帧 →
// invalidate / 变更后失效），不定时轮询、聚焦不自动重拉、失败不重试——个别查询
// （如项目列表的后台 reconcile 兜底）按需在 useQuery 里覆写。
const queryClient = new QueryClient({
  defaultOptions: {
    // 数据源是本机 daemon，不是互联网：浏览器 offline 标记（Work Offline / DevTools
    // offline）下默认的 networkMode:'online' 会把查询永久挂起在 pending，页面卡死在
    // 加载中。恒发请求，失败按错误处理。
    queries: { staleTime: Infinity, refetchOnWindowFocus: false, retry: false, networkMode: 'always' },
  },
});

// 系统 notifications 的载体（Android Chromium 只认 registration.showNotification，
// 见 lib/browser-notify.ts）。仅安全上下文可注册（局域网 HTTP 下会失败，静默放弃）。
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    /* 注册失败只是少了系统通知，页面内 toast 照常 */
  });
}

// 对话 IndexedDB 缓存的全量清理挂在 session-status-store 的全量落账拍（那里才有
// 会话账，能判「不活跃超 24h」）；main.tsx 无会话账，不在此触发。

// React dev 构建给**每次组件渲染**写一条 user-timing（`performance.measure('<U+200B>'+组件名)`，
// react-dom-client.development.js 的 logComponentRender），条目常驻 performance timeline
// 永不回收——长开页面实测 25 万条 ≈ 数十 MB native 内存挂在主 VM 上（2026-11-30 堆快照定案：
// PerformanceMeasure 高居第二，ConvRowGate/Tooltip 各十几万条）。超过阈值就整批清掉；
// 生产构建不写这些条目，清理是空跑。
const PERF_ENTRY_CLEAN_AT = 5000;
setInterval(() => {
  if (performance.getEntriesByType('measure').length > PERF_ENTRY_CLEAN_AT) {
    performance.clearMarks();
    performance.clearMeasures();
  }
}, 60_000);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <ToastProvider>
          <SessionStatusProvider>
            <App />
          </SessionStatusProvider>
        </ToastProvider>
      </I18nProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
