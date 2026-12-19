import { describe, expect, it } from 'vitest';
import { targetKeyOf } from '@/components/popup/core/screen-target';
import {
  isPreviewTool,
  previewableTargetCount,
  previewUnavailableKey,
  screenTargetOfCandidate,
  screenTargetOfRemote,
} from '../preview-target';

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

    const desktop = screenTargetOfCandidate({ key: 'desktop', label: 'Desktop', kind: 'desktop' });
    expect(desktop.source).toBe('desktop');
    expect(desktop.transport).toBeUndefined();
    expect(targetKeyOf(desktop)).toBe('|0|desktop');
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

  it('不可用原因映射到文案键，不可用目标不计入角标', () => {
    expect(previewUnavailableKey('window-minimized')).toBe('preview.unavailableMinimized');
    expect(previewUnavailableKey('permission-denied: nope')).toBe('preview.unavailablePermission');
    expect(previewUnavailableKey('cdp-unreachable')).toBe('preview.unavailableCdp');
    expect(previewUnavailableKey('Debug port is not reachable')).toBe('preview.unavailableCdp');
    expect(previewUnavailableKey('Target process is not running')).toBe('preview.unavailableProcess');
    expect(previewUnavailableKey('capture-failed: boom')).toBe('preview.unavailableCapture');
    expect(previewUnavailableKey('capture-unavailable')).toBe('preview.unavailableCapture');
    expect(previewUnavailableKey('No supported browser found')).toBe('preview.unavailableBrowser');
    expect(previewUnavailableKey('something else')).toBe('preview.unavailable');

    expect(
      previewableTargetCount([
        { kind: 'cdp', key: 'cdp:1', label: 'A' },
        { kind: 'pid', key: 'pid:2', label: 'B', status: 'unavailable', reason: 'window-minimized' },
        { kind: 'url', key: 'url:x', label: 'C', status: 'ok' },
      ]),
    ).toBe(2);
    expect(previewableTargetCount(null)).toBe(0);
  });
});

describe('computer-use 类工具判据', () => {
  it('认 computer / cua_repl / Playwright MCP 工具名', () => {
    expect(isPreviewTool({ tool: 'mcp__cua_repl__js' })).toBe(true);
    expect(isPreviewTool({ tool: 'cua_repl.js' })).toBe(true);
    expect(isPreviewTool({ tool: 'computer' })).toBe(true);
    expect(isPreviewTool({ tool: 'mcp__computer-use__computer' })).toBe(true);
    expect(isPreviewTool({ tool: 'mcp__playwright__browser_click' })).toBe(true);
    expect(isPreviewTool({ tool: 'exec_command' })).toBe(false);
  });

  it('Skill / Bash 按 toolInput 认 playwright', () => {
    expect(isPreviewTool({ tool: 'Skill', livePayload: JSON.stringify({ skill: 'playwright-cli' }) })).toBe(true);
    expect(isPreviewTool({ tool: 'Bash', livePayload: JSON.stringify({ command: 'playwright-cli open' }) })).toBe(true);
    expect(isPreviewTool({ tool: 'Bash', livePayload: JSON.stringify({ command: 'pnpm test' }) })).toBe(false);
    expect(isPreviewTool({ tool: 'Bash', livePayload: 'not json' })).toBe(false);
  });
});
