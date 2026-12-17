/** WebView2 宿主通道（普通浏览器里没有 chrome.webview，静默跳过）。 */

export interface HostWebview {
  postMessage(m: string): void;
  addEventListener(t: string, l: (e: unknown) => void): void;
}

export function hostWebview(): HostWebview | null {
  return (window as unknown as { chrome?: { webview?: HostWebview } }).chrome?.webview ?? null;
}

export function postToHost(msg: string): void {
  hostWebview()?.postMessage(msg);
}
