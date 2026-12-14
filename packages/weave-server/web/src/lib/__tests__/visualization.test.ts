import { afterEach, describe, expect, it, vi } from 'vitest';
import { materialize, themeTokenNames, themeVarsOf, visualizationHeightCap } from '../visualization';

const VARS = {
  '--w-neutral-950': '10 10 10',
  '--w-neutral-50': '250 250 250',
  '--w-neutral-900': '23 23 23',
  '--w-neutral-800': '38 38 38',
  '--w-neutral-400': '163 163 163',
  '--w-neutral-700': '64 64 64',
  '--w-blue-500': '59 130 246',
  '--w-red-500': '239 68 68',
  '--w-emerald-500': '16 185 129',
  '--w-amber-500': '245 158 11',
  '--w-sky-500': '14 165 233',
  '--w-neutral-100': '245 245 245',
  '--w-neutral-200': '229 229 229',
  '--w-neutral-500': '115 115 115',
};

describe('visualizationHeightCap', () => {
  it('块再高也不超过气泡区的 70%', () => {
    expect(visualizationHeightCap(1440)).toBe(1008);
    expect(visualizationHeightCap(800)).toBe(560);
  });

  it('硬顶 1200：超大气泡区不再涨', () => {
    expect(visualizationHeightCap(4000)).toBe(1200);
  });

  it('气泡区不够也给足 320：装不下就整区滚，不把块压没', () => {
    expect(visualizationHeightCap(600)).toBe(420);
    expect(visualizationHeightCap(200)).toBe(320);
    expect(visualizationHeightCap(0)).toBe(320);
  });
});

describe('materialize', () => {
  it('fragment 原文原样进 body', () => {
    const frag = '<div id="x">hi</div>';
    const doc = materialize(frag, { theme: 'dark', vars: VARS });
    expect(doc).toContain('<body>\n<div id="x">hi</div>\n</body>');
  });

  it('CSP meta 存在且含 CDN 白名单', () => {
    const doc = materialize('<div/>', { theme: 'dark', vars: VARS });
    expect(doc).toMatch(/<meta http-equiv="Content-Security-Policy"/);
    expect(doc).toContain('https://cdn.jsdelivr.net');
    expect(doc).toContain("default-src 'none'");
  });

  it('color-scheme 跟随 weave 主题（iframe 里原生滚动条/表单控件不再跟系统走）', () => {
    expect(materialize('<div/>', { theme: 'dark', vars: VARS })).toContain('color-scheme: dark;');
    expect(materialize('<div/>', { theme: 'light', vars: VARS })).toContain('color-scheme: light;');
  });

  it('主题别名解析成实际色值（dark）', () => {
    const doc = materialize('<div/>', { theme: 'dark', vars: VARS });
    expect(doc).toContain('--background: rgb(10 10 10);');
    expect(doc).toContain('--foreground: rgb(250 250 250);');
    expect(doc).toContain('--card: rgb(23 23 23);');
    expect(doc).toContain('--muted: rgb(38 38 38);');
    expect(doc).toContain('--border: rgb(64 64 64);');
  });

  // 浅色下 neutral 令牌不镜像（tailwind.config.js NEUTRAL_LIGHT）：100–600 是深色
  // 文字、700–950 是浅色底
  const VARS_LIGHT = {
    '--w-neutral-50': '255 255 255',
    '--w-neutral-100': '10 10 10',
    '--w-neutral-200': '23 23 23',
    '--w-neutral-500': '82 82 82',
    '--w-neutral-700': '212 212 212',
    '--w-neutral-800': '229 229 229',
    '--w-neutral-900': '245 245 245',
    '--w-blue-500': '59 130 246',
    '--w-red-700': '185 28 28',
    '--w-emerald-700': '4 120 71',
    '--w-amber-700': '180 83 9',
    '--w-sky-700': '3 105 161',
  };

  it('主题别名解析成实际色值（light）', () => {
    const doc = materialize('<div/>', { theme: 'light', vars: VARS_LIGHT });
    expect(doc).toContain('--background: rgb(255 255 255);');
    expect(doc).toContain('--foreground: rgb(10 10 10);');
  });

  // 回归：底色类别名曾取 100/200 档——浅色下那是近黑色，`--muted` 面配
  // `--muted-foreground` 字深底深字；状态色 500 档在白底上没有文字对比度
  it('浅色主题的底色是浅色、状态色够深（可当文字）', () => {
    const doc = materialize('<div/>', { theme: 'light', vars: VARS_LIGHT });
    expect(doc).toContain('--muted: rgb(245 245 245);');
    expect(doc).toContain('--muted-foreground: rgb(82 82 82);');
    expect(doc).toContain('--border: rgb(229 229 229);');
    expect(doc).toContain('--input: rgb(212 212 212);');
    expect(doc).toContain('--secondary: rgb(245 245 245);');
    expect(doc).toContain('--secondary-foreground: rgb(23 23 23);');
    expect(doc).toContain('--accent: rgb(229 229 229);');
    expect(doc).toContain('--accent-foreground: rgb(10 10 10);');
    expect(doc).toContain('--danger: rgb(185 28 28);');
    expect(doc).toContain('--success: rgb(4 120 71);');
    expect(doc).toContain('--warning: rgb(180 83 9);');
    expect(doc).toContain('--info: rgb(3 105 161);');
  });

  it('缺令牌时回落 transparent（不产 NaN/undefined）', () => {
    const doc = materialize('<div/>', { theme: 'dark', vars: {} });
    expect(doc).toContain('--background: transparent;');
    expect(doc).not.toContain('undefined');
  });

  it('openai shim 与 resize 桥都在', () => {
    const doc = materialize('<div/>', { theme: 'dark', vars: VARS });
    expect(doc).toContain('window.openai');
    expect(doc).toContain("type: 'viz-resize'");
    expect(doc).toContain("parent.postMessage");
  });
});

describe('themeVarsOf', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 深浅两套主题规则都在样式表里，浅色在后（构建产物的真实顺序）。 */
  const install = (active: Record<string, string>): void => {
    class CSSStyleRuleStub {
      constructor(
        public selectorText: string,
        public style: unknown,
      ) {}
    }
    const rule = (selectorText: string, decls: Record<string, string>): unknown =>
      new CSSStyleRuleStub(selectorText, {
        length: Object.keys(decls).length,
        item: (i: number) => Object.keys(decls)[i]!,
        getPropertyValue: (prop: string) => decls[prop] ?? '',
      });
    vi.stubGlobal('CSSStyleRule', CSSStyleRuleStub);
    vi.stubGlobal('document', {
      styleSheets: [
        {
          cssRules: [
            rule(':root, [data-theme="dark"]', { '--w-neutral-950': '10 10 10', '--w-neutral-50': '250 250 250' }),
            rule('[data-theme="light"]', { '--w-neutral-950': '250 250 250', '--w-neutral-50': '255 255 255' }),
          ],
        },
      ],
      documentElement: {},
    });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: (name: string) => active[name] ?? '' }));
    vi.stubGlobal('window', {});
  };

  // 回归（2026-12-14 用户实测：深色界面里渲染块出现浅灰卡片配白字）：值取自声明
  // 时恒是靠后的浅色那套，深色主题下整个色板都是浅色的
  it('深色主题下取当前生效的深色值，不是声明序靠后的浅色那套', () => {
    install({ '--w-neutral-950': '10 10 10', '--w-neutral-50': '250 250 250' });
    expect(themeVarsOf()).toEqual({ '--w-neutral-950': '10 10 10', '--w-neutral-50': '250 250 250' });
  });

  it('浅色主题下取浅色值', () => {
    install({ '--w-neutral-950': '250 250 250', '--w-neutral-50': '255 255 255' });
    expect(themeVarsOf()).toEqual({ '--w-neutral-950': '250 250 250', '--w-neutral-50': '255 255 255' });
  });

  it('令牌名只收主题规则上的 --w-*，读不了的样式表跳过', () => {
    class CSSStyleRuleStub {
      constructor(
        public selectorText: string,
        public style: unknown,
      ) {}
    }
    vi.stubGlobal('CSSStyleRule', CSSStyleRuleStub);
    const decls = (entries: string[]): unknown => ({
      length: entries.length,
      item: (i: number) => entries[i]!,
      getPropertyValue: () => '',
    });
    const sheet = (rules: unknown[]): { cssRules: CSSRuleList } => ({
      cssRules: rules as unknown as CSSRuleList,
    });
    const names = themeTokenNames([
      sheet([new CSSStyleRuleStub('.btn', decls(['--w-blue-500', 'color']))]),
      sheet([new CSSStyleRuleStub('[data-theme="light"]', decls(['--w-neutral-50', '--other', '--w-edge']))]),
    ]);
    expect(names.sort()).toEqual(['--w-edge', '--w-neutral-50']);
  });
});
