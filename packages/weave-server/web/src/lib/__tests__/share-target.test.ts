import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consumeShareOpenIntent,
  markShareOpenIntent,
  queueSharedFiles,
  readShareTarget,
  requeueSharedFiles,
  takeSharedFiles,
} from '../share-target';

function fakeCache() {
  const store = new Map<string, Response>();
  const urlOf = (key: string | Request): string => (typeof key === 'string' ? key : key.url);
  return {
    store,
    cache: {
      async match(key: string | Request) {
        const res = store.get(urlOf(key));
        return res ? res.clone() : undefined;
      },
      async keys() {
        return [...store.keys()].map((u) => new Request(u));
      },
      async delete(key: string | Request) {
        return store.delete(urlOf(key));
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('share-target', () => {
  it('文本与文件并存时保留文本，保留 lastModified 并统计缺失文件', async () => {
    const origin = 'https://weave.test';
    const id = 'share-1';
    const base = `${origin}/__share-target/${id}/`;
    const { store, cache } = fakeCache();
    store.set(
      `${base}meta`,
      new Response(
        JSON.stringify({
          id,
          createdAt: 1000,
          title: 'Doc',
          text: 'hello',
          url: 'https://example.com',
          files: [
            { name: 'a.txt', type: 'text/plain', size: 2, lastModified: 1234, key: `${base}file/0` },
            { name: 'gone.txt', type: 'text/plain', size: 1, key: `${base}file/1` },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
    store.set(`${base}file/0`, new Response('hi', { headers: { 'content-type': 'text/plain' } }));
    vi.stubGlobal('window', { location: { origin } });
    vi.stubGlobal('caches', { open: async () => cache });

    const payload = await readShareTarget(id);
    expect(payload).not.toBeNull();
    expect(payload!.missing).toBe(1);
    expect(payload!.files.map((f) => f.name)).toEqual(['a.txt', 'shared-text.txt']);
    expect(payload!.files[0]!.lastModified).toBe(1234);
    expect(await payload!.files[1]!.text()).toBe('Doc\nhello\nhttps://example.com');
  });

  it('按会话暂存并在取走时清空', async () => {
    const f = new File(['hi'], 'a.txt', { type: 'text/plain' });
    queueSharedFiles('share-session-1', [f]);
    expect((await takeSharedFiles('share-session-1')).map((x) => x.name)).toEqual(['a.txt']);
    expect(await takeSharedFiles('share-session-1')).toEqual([]);
  });

  it('取走后未交付可放回队列（StrictMode 双跑 / 提前卸载）', async () => {
    const f = new File(['hi'], 'b.png', { type: 'image/png' });
    queueSharedFiles('share-session-requeue', [f]);
    const first = await takeSharedFiles('share-session-requeue');
    expect(first.map((x) => x.name)).toEqual(['b.png']);
    requeueSharedFiles('share-session-requeue', first);
    expect((await takeSharedFiles('share-session-requeue')).map((x) => x.name)).toEqual(['b.png']);
    expect(await takeSharedFiles('share-session-requeue')).toEqual([]);
  });

  it('打开意图只消费一次', () => {
    markShareOpenIntent('share-session-2');
    expect(consumeShareOpenIntent('share-session-2')).toBe(true);
    expect(consumeShareOpenIntent('share-session-2')).toBe(false);
  });
});
