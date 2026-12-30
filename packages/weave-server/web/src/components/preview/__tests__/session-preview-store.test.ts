import { describe, expect, it } from 'vitest';
import type { PreviewCandidate } from '@/lib/api';
import { pickSessionPreviewCandidate } from '../session-preview-store';

const candidate = (partial: Partial<PreviewCandidate> & { key: string; kind: PreviewCandidate['kind'] }): PreviewCandidate => ({
  label: partial.key,
  ...partial,
});

describe('pickSessionPreviewCandidate', () => {
  it('优先可用目标：CDP > 会话窗口/web > 桌面兜底', () => {
    expect(
      pickSessionPreviewCandidate([
        candidate({ key: 'desktop:1', kind: 'desktop' }),
        candidate({ key: 'pid:2:3', kind: 'pid' }),
        candidate({ key: 'cdp:9333', kind: 'cdp', status: 'unavailable', reason: 'cdp-unreachable' }),
        candidate({ key: 'url:http://127.0.0.1:3000/', kind: 'url' }),
      ])?.key,
    ).toBe('pid:2:3');
    expect(
      pickSessionPreviewCandidate([
        candidate({ key: 'desktop:1', kind: 'desktop' }),
        candidate({ key: 'url:http://127.0.0.1:3000/', kind: 'url' }),
      ])?.key,
    ).toBe('url:http://127.0.0.1:3000/');
    expect(
      pickSessionPreviewCandidate([
        candidate({ key: 'desktop:1', kind: 'desktop' }),
        candidate({ key: 'cdp:9333', kind: 'cdp' }),
        candidate({ key: 'pid:2:3', kind: 'pid' }),
      ])?.key,
    ).toBe('cdp:9333');
    expect(pickSessionPreviewCandidate([candidate({ key: 'desktop:1', kind: 'desktop' })])?.key).toBe('desktop:1');
  });

  it('多个可用 CDP 浏览器取最新启动的，旧画面不顶掉新画面', () => {
    expect(
      pickSessionPreviewCandidate([
        candidate({ key: 'cdp:1111', kind: 'cdp', startedAt: 1000 }),
        candidate({ key: 'cdp:2222', kind: 'cdp', startedAt: 3000 }),
        candidate({ key: 'cdp:3333', kind: 'cdp', startedAt: 2000 }),
      ])?.key,
    ).toBe('cdp:2222');
  });

  it('全部不可用时不选，避免自动挂上连不上的窗口', () => {
    expect(
      pickSessionPreviewCandidate([
        candidate({ key: 'cdp:9333', kind: 'cdp', status: 'unavailable' }),
        candidate({ key: 'pid:2:3', kind: 'pid', status: 'unavailable' }),
      ]),
    ).toBeNull();
  });
});
