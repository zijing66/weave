import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nProvider } from '@/i18n/I18nProvider';
import { ToastProvider } from '@/components/Toast';
import { ConversationPane } from '../ConversationPane';

// 会话行已不存在（被清理/删除）：pane 自己认领空态
vi.mock('@/components/tasks/session-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/tasks/session-scope')>();
  return {
    ...actual,
    useSessionScope: () => ({
      sessionRow: null,
      settled: true,
      fetchError: null,
      status: undefined,
      question: null,
      modelCatalog: {},
      refreshRow: async () => {},
    }),
  };
});

describe('ConversationPane 会话已清理的空态（renderToString 结构锚）', () => {
  const render = (props: { onClose?: () => void; onFrameReclaim?: () => void } = {}): string =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <I18nProvider>
          <ToastProvider>
            <ConversationPane
              sessionId="tpxpt2d0000"
              projectId={1}
              label="aadl g6 test backend"
              projectLabel="avic"
              {...props}
            />
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );

  it('空态仍摆头部与关闭按钮（框架页无外层窗头，没它这扇关不掉）', () => {
    const html = render({ onClose: () => {}, onFrameReclaim: () => {} });
    expect(html).toContain('会话已被清理（空会话超期或已删除），此对话不再可用');
    expect(html).toContain('aria-label="关闭此分屏"');
    expect(html).toContain('aadl g6 test backend');
  });

  it('没给 onClose 就不摆关闭按钮', () => {
    const html = render();
    expect(html).toContain('会话已被清理（空会话超期或已删除），此对话不再可用');
    expect(html).not.toContain('aria-label="关闭此分屏"');
  });
});
