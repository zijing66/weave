import { describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { I18nProvider } from '@/i18n/I18nProvider';
import type { LaunchStateEntry } from '@/lib/api';
import { LaunchEntryEditor, LaunchMenu } from '../LaunchMenu';

// SSR 渲染器不支持 portal：createPortal 桩成 children 原样内联（结构断言只看
// 序列化产物，落点容器无关紧要——临时浏览器 mock，真交互在真实 DOM 里验证）。
vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: ReactNode) => children };
});

// menuPos 在渲染期读视口尺寸、portal 落点求值 document.body（SSR 环境
// 两者都缺，最小桩即可——createPortal 已被桩掉，body 只是占位实参）。
const g = globalThis as Record<string, unknown>;
if (typeof g.window === 'undefined')
  g.window = {
    innerWidth: 1920,
    innerHeight: 1080,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
if (typeof g.document === 'undefined') g.document = { body: { nodeType: 1 } };

/**
 * 启动进程弹层：dirty 判定纯函数矩阵 + renderToString 结构断言（本仓无 DOM
 * 测试环境——交互路径（Esc/遮罩/返回/确认框）走应用内控件与既有 back-pop /
 * ConfirmDialog 通道，源码级依赖既有已测组件，这里只锚结构和 dirty 口径）。
 */

const base = {
  id: 'e1',
  name: 'dev',
  command: 'pnpm dev',
  cwd: '.',
  env: {},
  target: 'web' as const,
  autostart: false,
  sandbox: 'none' as const,
  createdAt: '2026-12-10T00:00:00Z',
  updatedAt: '2026-12-10T00:00:00Z',
};

const entry = (over: Partial<LaunchStateEntry['entry']> = {}): LaunchStateEntry => ({
  entry: { ...base, ...over },
  live: [],
  history: [],
});

describe('LaunchMenu 渲染（renderToString 结构锚）', () => {
  const render = (entries: LaunchStateEntry[]): string =>
    renderToString(
      <I18nProvider>
        <LaunchMenu
          menu={
            {
              project: { id: 1, name: 'demo' },
              x: 10,
              y: 10,
              anchor: { contains: () => false },
            } as never
          }
          entries={entries}
          failedEntryIds={new Set(['e1'])}
          onRefresh={() => {}}
          onRunLaunched={() => {}}
          onPreview={() => {}}
          onRemotePreview={() => {}}
          onLocalPreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    );

  it('一级列表：条目行带运行/编辑/删除三枚 + 新增条目钮 + 失败红点', () => {
    const html = render([entry()]);
    expect(html).toContain('pnpm dev');
    expect(html).toContain('aria-label="运行（再点一次可并行多开）"');
    expect(html).toContain('aria-label="编辑"');
    expect(html).toContain('aria-label="删除"');
    expect(html).toContain('新增条目');
    expect(html).toContain('bg-red-400');
  });

  it('空列表：如实空态文案', () => {
    expect(render([])).toContain('还没有启动条目');
  });
});

describe('LaunchEntryEditor 渲染（renderToString 结构锚）', () => {
  const renderEditor = (base: LaunchStateEntry['entry'] | null): string =>
    renderToString(
      <I18nProvider>
        <LaunchEntryEditor
          projectId={1}
          base={base}
          onClose={() => {}}
          onSaved={() => {}}
        />
      </I18nProvider>,
    );

  it('应用内控件：文本框走 ui/Input（统一聚焦描边）、下拉走 Combobox 触发钮、开关走 Switch——无裸 select/checkbox', () => {
    const html = renderEditor(base);
    // 档位触发钮摆当前值文案（Combobox 收起态）
    expect(html).toContain('Web 终端（Runtime Host）');
    expect(html).toContain('无');
    // 随 Host 启动 = Switch（role="switch"）
    expect(html).toContain('role="switch"');
    // 原生下拉/勾选框退场（2026-11-03 裁决：web 控件不裸写原生）；文本框
    // 的 <input> 来自 ui/Input（mac-accent 聚焦描边类为统一控件指纹）。
    expect(html).not.toContain('<select');
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('focus:border-mac-accent/50');
    expect(html).toContain('aria-haspopup="listbox"');
    // 操作对：取消（requestClose）/ 保存
    expect(html).toContain('取消');
    expect(html).toContain('保存');
  });

  it('编辑态标题带条目名；strict 档渲染上限两输入（初值反推自 sandboxLimits）', () => {
    const saved: LaunchStateEntry['entry'] = {
      ...base,
      sandbox: 'strict',
      sandboxLimits: { memoryBytes: 2 * 1024 ** 3, cpuRate: 4000 },
    };
    const html = renderEditor(saved);
    expect(html).toContain('编辑「dev」');
    expect(html).toContain('value="2"');
    expect(html).toContain('value="40"');
    expect(html).toContain('GiB');
  });

  it('新增态标题与占位', () => {
    const html = renderEditor(null);
    expect(html).toContain('新增启动条目');
    expect(html).toContain('pnpm dev');
  });
});
