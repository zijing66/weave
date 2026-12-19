/**
 * 桌面端「打开方式」（File Handling API）：manifest 的 file_handlers 把文件
 * 交给已安装的 PWA，页面经 window.launchQueue 拿到 FileSystemFileHandle 列表，
 * 再读出 File 交给会话选择器。Android Chrome 不支持 file_handlers，只有桌面端生效。
 */

interface LaunchFileHandle {
  getFile(): Promise<File>;
}

interface LaunchParamsLike {
  files?: ReadonlyArray<LaunchFileHandle>;
}

interface LaunchQueueLike {
  setConsumer(consumer: (params: LaunchParamsLike) => void): void;
}

type OpenFilesListener = (files: File[]) => void;

const listeners = new Set<OpenFilesListener>();
let pending: File[] | null = null;
let initialized = false;

function emitOpenFiles(files: File[]): void {
  if (files.length === 0) return;
  if (listeners.size === 0) {
    pending = files;
    return;
  }
  for (const listener of listeners) listener(files);
}

export function subscribeOpenFiles(listener: OpenFilesListener): () => void {
  listeners.add(listener);
  if (pending) {
    const files = pending;
    pending = null;
    listener(files);
  }
  return () => {
    listeners.delete(listener);
  };
}

export function initOpenFileHandling(): void {
  if (initialized || typeof window === 'undefined') return;
  const launchQueue = (window as Window & { launchQueue?: LaunchQueueLike }).launchQueue;
  if (!launchQueue) return;
  initialized = true;
  launchQueue.setConsumer((params) => {
    const handles = params.files ?? [];
    if (handles.length === 0) return;
    void Promise.all(
      handles.map((handle) =>
        Promise.resolve()
          .then(() => handle.getFile())
          .catch(() => null),
      ),
    ).then((files) => {
      emitOpenFiles(files.filter((file): file is File => file !== null));
    });
  });
}
