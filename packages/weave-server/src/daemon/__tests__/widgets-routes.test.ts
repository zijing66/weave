import { describe, expect, it } from 'vitest';
import {
  downloadNameOf,
  isBlockedDownloadName,
  renderModelContext,
} from '../routes/session-insights/widgets-routes.js';
import { openDatabase } from '../../db/db.js';
import { WidgetStateRepository } from '../../repositories/widget-states.js';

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


describe('WidgetStateRepository 实例封口', () => {
  it('consumeInstance 幂等保留首次结果，instances 按会话列出', () => {
    const db = openDatabase(':memory:');
    const repo = new WidgetStateRepository(db);
    const first = repo.consumeInstance('s1', 'c1', 'picked A');
    const again = repo.consumeInstance('s1', 'c1', 'picked B');
    expect(first.consumedAt).toBe(again.consumedAt);
    expect(repo.instance('s1', 'c1')?.summary).toBe('picked A');
    expect(repo.instances('s1').get('c1')?.summary).toBe('picked A');
    expect(repo.instances('s2').size).toBe(0);
    db.close();
  });
});
