import { describe, expect, it } from 'vitest';
import { hasPathLike, pathInToken, remarkPaths } from '../path-links';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

/**
 * 气泡路径识别的判据回归（纯逻辑，组件不测）。用例来自 2026-11-30 的 11 月
 * 语料抽查（8 626 条渲染正文，4.5M 字符）：每条正例都是语料里一次真实命中，
 * 反例是 v1 曾误报的形状。
 */
describe('pathInToken 正例', () => {
  const hit = (tok: string) => pathInToken(tok)?.path;

  it('相对路径与绝对路径', () => {
    expect(hit('docs/RULES.md')).toBe('docs/RULES.md');
    expect(hit('src/index.ts')).toBe('src/index.ts');
    expect(hit('web/src/components/ui')).toBe('web/src/components/ui');
    expect(hit('D:\\GitRepo\\AIRepo\\weave\\packages\\weave-server\\src\\db\\db.ts')).toBe(
      'D:\\GitRepo\\AIRepo\\weave\\packages\\weave-server\\src\\db\\db.ts',
    );
    expect(hit('~/vxdock-dev')).toBe('~/vxdock-dev');
    expect(hit('/usr/bin/cmake')).toBe('/usr/bin/cmake');
    expect(hit('D:\\')).toBe('D:\\');
  });

  it('中文段、环境变量前缀、目录收尾', () => {
    expect(hit('Notes/00-raw/2026-10-31/日记-Jira-A2E6NRTWKI.md')).toBe('Notes/00-raw/2026-10-31/日记-Jira-A2E6NRTWKI.md');
    expect(hit('docs/依赖声明单源化方案-2026-11-27.md')).toBe('docs/依赖声明单源化方案-2026-11-27.md');
    expect(hit('%TEMP%\\weave-undo-test\\')).toBe('%TEMP%\\weave-undo-test\\');
    expect(hit('.claude/')).toBe('.claude/');
    expect(hit('scripts/')).toBe('scripts/');
  });

  it('粘连字符右截，垃圾留在 tail（渲染原文不丢）', () => {
    expect(pathInToken('D:\\x\\auth.json）拉取')).toMatchObject({ path: 'D:\\x\\auth.json', tail: '）拉取' });
    expect(pathInToken('.git/info/exclude（个人排除）里的文件')).toMatchObject({
      path: '.git/info/exclude',
      tail: '（个人排除）里的文件',
    });
  });

  it('行号后缀（单行/区间/列表）剥进 line', () => {
    expect(pathInToken('a/b/c.ts:42')).toMatchObject({ path: 'a/b/c.ts', line: 42 });
    expect(pathInToken('a/b/c.ts:42-60')).toMatchObject({ path: 'a/b/c.ts', line: 42 });
    expect(pathInToken('packages/weave-server/web/src/components/tasks/SessionMessages.tsx:1181,1198')).toMatchObject({
      path: 'packages/weave-server/web/src/components/tasks/SessionMessages.tsx',
      line: 1181,
    });
    expect(pathInToken('web/src/components/tasks/use-draft-editor.ts:545/626')).toMatchObject({
      path: 'web/src/components/tasks/use-draft-editor.ts',
      line: 545,
    });
  });

  it('宿主路径引用 @ 前缀只取路径本体，@ 回 lead 原位输出', () => {
    const r = pathInToken('@aadl-adapter/docs/a.xlsx');
    expect(r).toMatchObject({ path: 'aadl-adapter/docs/a.xlsx', tail: '', lead: '@' });
    // 2026-12-07 用户实测：`@` 进过 tail，渲染成「路径…@」——@ 从开头搬到了中间
    expect(pathInToken('@Notes/02-private/2-work/formal/工作项目/'), 'lead 不进 tail').toMatchObject({
      path: 'Notes/02-private/2-work/formal/工作项目/',
      lead: '@',
      tail: '',
    });
  });
});

describe('pathInToken 反例', () => {
  it('比例/日期/编号（v1 曾误报）', () => {
    for (const tok of ['7/7', '1/2', '9/9', '69/176', '2026/11/30', '~10/720', 'alpha.40/41']) {
      expect(pathInToken(tok), tok).toBeNull();
    }
  });

  it('git range', () => {
    for (const tok of ['origin/main..HEAD', 'main...origin/main']) {
      expect(pathInToken(tok), tok).toBeNull();
    }
  });

  it('URL / 域名 / IP', () => {
    for (const tok of ['github.com/zijing66/weave', 'open.feishu.cn/open-apis/bot/v2/hook/', '127.0.0.1']) {
      expect(pathInToken(tok), tok).toBeNull();
    }
  });

  it('文件名当目录（散文列举）', () => {
    for (const tok of ['CLAUDE.md/AGENTS.md', 'SerialRxTimer.cpp/.hpp', 'pom.xml/package.json', 'start.ts/dev-entry.ts']) {
      expect(pathInToken(tok), tok).toBeNull();
    }
  });

  it('中文散文斜杠', () => {
    for (const tok of ['凭据不进库/日志/UI', '右键/尺寸/位置', '和/或者']) {
      expect(pathInToken(tok), tok).toBeNull();
    }
  });

  it('英文短语 / API 路由 / 单段', () => {
    for (const tok of ['and/or', 'TCP/IP', 'foo/bar', 'Spawning/Exit', '/api/events', '/sessions']) {
      expect(pathInToken(tok), tok).toBeNull();
    }
  });

  it('截断出来的残片', () => {
    expect(pathInToken('border-edge/[0.1]')).toBeNull();
    expect(pathInToken('cmake/ninja/g++')).toBeNull();
  });
});

describe('hasPathLike', () => {
  it('正文里有一个真路径就为 true', () => {
    expect(hasPathLike('改了 packages/weave-server/web/src/lib/sse.ts 的补发')).toBe(true);
    expect(hasPathLike('7/7 通过，1/2 覆盖')).toBe(false);
  });

  it('gate 与渲染同口径（图标亮 ⇔ 开关后真有 chip）', () => {
    // chip 计数 = AssistantMarkdown 同款管线（gfm + remarkPaths）跑完数 weave-path: link
    const chipCount = (md: string): number => {
      const proc = unified().use(remarkParse).use(remarkGfm).use(remarkPaths('s'));
      const tree = proc.runSync(proc.parse(md)) as { type: string; children?: unknown[] };
      const f = (n: { type: string; url?: string; children?: { type: string; url?: string; children?: never[] }[] }): number =>
        n.type === 'link' && String(n.url).startsWith('weave-path:')
          ? 1
          : (n.children ?? []).reduce((acc: number, c) => acc + f(c as never), 0);
      return f(tree as never);
    };
    const cases = [
      // 图标亮但 chip 为 0 的旧空转（路径只在含空格行内 code 里）
      ['改了 `src/a.ts src/b.ts`。', false],
      // 真有 chip
      ['入口是 `src/lib/api/client.ts`。', true],
      ['入口是 src/lib/api/client.ts。', true],
      ['**src/lib/api/client.ts** 是入口。', true],
      ['见 docs/RULES.md 与 ~/.claude/skills/x/SKILL.md。', true],
      // 围栏整块纯路径：整块换 chip（2026-12-07 裁决）；带语言标/多行代码不换
      ['```\nsrc/lib/api/client.ts\n```', true],
      ['```\nD:\\GitRepo\\AIRepo\\weave\\src\\db\\db.ts\n```', true],
      ['```bash\nclaude --resume src/lib/api/client.ts\n```', false],
      ['```\nconst x = 1;\n```', false],
      // 散文/比例不亮
      ['凭据不进库/日志/UI。', false],
      ['7/7 通过', false],
    ] as const;
    for (const [md, want] of cases) {
      expect(hasPathLike(md), md).toBe(want);
      expect(chipCount(md) > 0, md).toBe(want);
    }
  });
});
