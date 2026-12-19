import { afterEach, describe, expect, it, vi } from 'vitest';

type Consumer = (params: { files?: Array<{ getFile(): Promise<File> }> }) => void;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('open-file', () => {
  it('launchQueue 读取文件后通知订阅者', async () => {
    let consumer: Consumer | null = null;
    vi.stubGlobal('window', {
      launchQueue: {
        setConsumer: (cb: Consumer) => {
          consumer = cb;
        },
      },
    });
    const { initOpenFileHandling, subscribeOpenFiles } = await import('../open-file');
    const got: string[][] = [];
    const unsubscribe = subscribeOpenFiles((files) => got.push(files.map((f) => f.name)));
    initOpenFileHandling();
    consumer!({ files: [{ getFile: async () => new File(['hi'], 'a.txt', { type: 'text/plain' }) }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(got).toEqual([['a.txt']]);
    unsubscribe();
  });

  it('无订阅者时暂存，订阅后补发', async () => {
    let consumer: Consumer | null = null;
    vi.stubGlobal('window', {
      launchQueue: {
        setConsumer: (cb: Consumer) => {
          consumer = cb;
        },
      },
    });
    const { initOpenFileHandling, subscribeOpenFiles } = await import('../open-file');
    initOpenFileHandling();
    consumer!({ files: [{ getFile: async () => new File(['hi'], 'b.png', { type: 'image/png' }) }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const got: string[][] = [];
    const unsubscribe = subscribeOpenFiles((files) => got.push(files.map((f) => f.name)));
    expect(got).toEqual([['b.png']]);
    unsubscribe();
  });
});
