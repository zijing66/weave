import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { I18nProvider } from '@/i18n/I18nProvider';
import { ArchitectureGlobalEmpty, ArchitectureEmptyState } from '@/components/architecture/states/ArchitectureStates';
import { MainCategory as CategoryType, MAIN_CATEGORIES } from '@/components/CategoryBar';
import { toChartNodes } from '@/components/architecture/architecture-model';
import { GlobalArchitectureSection } from '@/components/settings/GlobalArchitectureSection';

describe('architecture web structure anchors', () => {
  it('registers the sixth architecture category in CategoryBar', () => {
    expect(MAIN_CATEGORIES.map((c) => c.key)).toContain('architecture');
    const key: CategoryType = 'architecture';
    expect(key).toBe('architecture');
  });

  it('renders global empty and not-indexed states with translated text', () => {
    const globalHtml = renderToString(
      <I18nProvider>
        <ArchitectureGlobalEmpty />
      </I18nProvider>,
    );
    expect(globalHtml).toContain('项目级');
    const emptyHtml = renderToString(
      <I18nProvider>
        <ArchitectureEmptyState onReindex={() => {}} pending={false} />
      </I18nProvider>,
    );
    expect(emptyHtml).toContain('尚未建立架构索引');
    expect(emptyHtml).toContain('重新索引');
  });

  it('chart data carries stable node ids for selection', () => {
    const data = toChartNodes({
      id: 'root',
      name: 'p',
      path: '',
      kind: 'project',
      value: 1,
      colorValue: null,
      colorLabel: null,
      children: [{ id: 'file:a.ts', name: 'a.ts', path: 'a.ts', kind: 'file', value: 1, colorValue: null, colorLabel: null }],
    }, 'none');
    expect(JSON.stringify(data)).toContain('file:a.ts');
  });

  it('renders architecture settings section controls', () => {
    const html = renderToString(
      <I18nProvider>
        <GlobalArchitectureSection
          settings={{ architecture: { enabled: true, cache: { location: 'project', analysisMaxBytes: 1 }, providers: { extraPaths: [], extraPackages: [], disabled: [] }, semanticReview: { enabled: false, sendSourceSnippets: false, maxCharsPerFile: 1, maxFilesPerRun: 1, maxCharsPerRun: 1, timeoutMs: 1, maxRunsPerHour: 1, cacheTtlMs: 1, promptVersion: 'v' }, hookContext: { enabled: false, maxChars: 1 } } } as never}
          setSettings={() => {}}
          dirty={false}
        />
      </I18nProvider>,
    );
    expect(html).toContain('架构分析');
    expect(html).toContain('索引缓存位置');
    expect(html).toContain('启用架构分析');
  });
});
