import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { I18nProvider } from '@/i18n/I18nProvider';
import { Collapsible } from '../conv-widgets';

describe('Collapsible 首帧折叠态', () => {
  const render = (open: boolean): string =>
    renderToString(
      <I18nProvider>
        <Collapsible text="很长的回复" open={open} onToggle={() => {}} disabled={false}>
          <p>很长的回复</p>
        </Collapsible>
      </I18nProvider>,
    );

  it('收起态首帧按折叠高度占位，避免虚拟窗口挂载期先甩全文高度', () => {
    expect(render(false)).toContain('max-height:3.75rem');
  });

  it('展开态不做高度裁剪', () => {
    expect(render(true)).not.toContain('max-height:3.75rem');
  });
});
