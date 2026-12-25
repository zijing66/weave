import { describe, expect, it } from 'vitest';
import {
  downloadNameOf,
  isBlockedDownloadName,
  renderModelContext,
} from '../routes/session-insights/widgets-routes.js';

describe('renderModelContext', () => {
  it('合并 text/resource 与 structuredContent；空内容表示清空', () => {
    expect(
      renderModelContext(
        [
          { type: 'text', text: 'selection: 3 rows' },
          { type: 'resource', resource: { text: 'note' } },
        ],
        { rows: 3 },
      ),
    ).toEqual({ ok: true, text: 'selection: 3 rows\n\nnote\n\n{"rows":3}' });
    expect(renderModelContext([], undefined)).toEqual({ ok: true, text: null });
    expect(renderModelContext(undefined, undefined)).toEqual({ ok: true, text: null });
  });

  it('拒绝图片/二进制资源与超限内容', () => {
    expect(renderModelContext([{ type: 'image', data: 'x', mimeType: 'image/png' }], undefined).ok).toBe(false);
    expect(
      renderModelContext([{ type: 'resource', resource: { blob: 'YQ==' } }], undefined).ok,
    ).toBe(false);
    expect(renderModelContext([{ type: 'text', text: 'x'.repeat(70_000) }], undefined).ok).toBe(false);
  });
});

describe('download 文件名与扩展名闸', () => {
  it('取 URI 最后一段并净化；拦截危险扩展名', () => {
    expect(downloadNameOf('file:///tmp/my%20report.csv')).toBe('my report.csv');
    expect(downloadNameOf('ui://srv/..%2Fsecret.txt', 'fallback.csv')).toBe('_secret.txt');
    expect(downloadNameOf('data:text/plain;base64,YQ==', 'fallback.txt')).toBe('fallback.txt');
    expect(isBlockedDownloadName('setup.exe')).toBe(true);
    expect(isBlockedDownloadName('report.csv')).toBe(false);
  });
});
