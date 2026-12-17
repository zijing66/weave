import { describe, expect, it } from 'vitest';
import { targetKeyOf } from '@/components/popup/core/screen-target';
import { screenTargetOfCandidate, screenTargetOfRemote } from '../preview-target';

describe('预览目标构造', () => {
  it('本机候选按类型映射画面源，cdp 走 jpeg', () => {
    const cdp = screenTargetOfCandidate({ key: 'cdp:1', label: 'Chrome', kind: 'cdp' });
    expect(cdp).toMatchObject({
      instanceId: 'cdp:1',
      target: 'cdp:1',
      projectId: 0,
      label: 'Chrome',
      source: 'cdp',
      transport: 'jpeg',
    });
    expect(targetKeyOf(cdp)).toBe('|0|cdp:1');

    const url = screenTargetOfCandidate({ key: 'http://localhost:3000', label: 'Web', kind: 'url' });
    expect(url.source).toBe('browser');
    expect(url.transport).toBeUndefined();

    const pid = screenTargetOfCandidate({ key: 'pid:42', label: 'Window', kind: 'pid' });
    expect(pid.source).toBe('desktop');
    expect(pid.transport).toBeUndefined();
  });

  it('远程实例带 peerId 且键形按 peer 区分', () => {
    const target = screenTargetOfRemote({
      peerId: 'peer-1',
      instanceId: 'inst-1',
      label: 'peer · proj',
      transport: 'webrtc',
      source: 'browser',
    });
    expect(target).toMatchObject({
      peerId: 'peer-1',
      instanceId: 'inst-1',
      label: 'peer · proj',
      transport: 'webrtc',
      source: 'browser',
    });
    expect(targetKeyOf(target)).toBe('peer-1|0|inst-1');
  });
});
