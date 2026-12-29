import { describe, expect, it } from 'vitest';
import { renderToString } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nProvider } from '@/i18n/I18nProvider';
import { AuditOutcomesPanel } from '@/components/architecture/health/AuditOutcomesPanel';
import { ToastProvider } from '@/components/Toast';
import { RuntimeEvidencePanel } from '@/components/architecture/runtime/RuntimeEvidencePanel';
import { architectureKeys } from '@/components/architecture/use-architecture-queries';
import { ArchitectureGlobalEmpty, ArchitectureEmptyState } from '@/components/architecture/states/ArchitectureStates';
import { CategoryBar, MainCategory as CategoryType, MAIN_CATEGORIES } from '@/components/CategoryBar';
import { toChartNodes } from '@/components/architecture/architecture-model';
import { GlobalArchitectureSection } from '@/components/settings/GlobalArchitectureSection';
import { ReviewList } from '@/components/architecture/review/ReviewList';
import { HealthPanel } from '@/components/architecture/health/HealthPanel';
import { formatStamp } from '@/lib/hook-payload';

describe('architecture web structure anchors', () => {
  it('registers the sixth architecture category in CategoryBar', () => {
    expect(MAIN_CATEGORIES.map((c) => c.key)).toContain('architecture');
    const key: CategoryType = 'architecture';
    expect(key).toBe('architecture');
  });

  it('shows architecture overview summary on the category card', () => {
    const baseData = {
      files: 12,
      outdated: 0,
      hooksRules: 1,
      sessions: 2,
      orchestrations: 1,
      statuslineSource: null,
      architectureState: 'ready' as const,
      architectureFiles: 2382,
      architectureViolations: 3,
      architecturePending: 0,
    };
    const html = renderToString(
      <I18nProvider>
        <CategoryBar category="architecture" onSelect={() => {}} data={baseData} />
      </I18nProvider>,
    );
    expect(html).toContain('2,382 文件 · 3 不合规');
    const globalHtml = renderToString(
      <I18nProvider>
        <CategoryBar
          category="architecture"
          onSelect={() => {}}
          data={{ ...baseData, architectureState: 'global', architectureFiles: null, architectureViolations: null }}
        />
      </I18nProvider>,
    );
    expect(globalHtml).toContain('项目级');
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

  it('renders review list rows for small queues', () => {
    const html = renderToString(
      <ReviewList
        items={[
          { id: 'p1', type: 'module', status: 'pending', summary: 'module proposal alpha', source: 'ai', createdAt: '2026-12-22T00:00:00.000Z' },
          { id: 'p2', type: 'rule', status: 'approved', summary: 'rule proposal beta', source: 'manual', createdAt: '2026-12-22T00:00:01.000Z' },
        ]}
        selectedId="p1"
        onSelect={() => {}}
      />,
    );
    expect(html).toContain('module proposal alpha');
    expect(html).toContain('rule proposal beta');
    expect(html).toContain(formatStamp('2026-12-22T00:00:00.000Z'));
    expect(html).not.toContain('2026-12-22T00:00:00.000Z');
  });

  it('renders health metrics grouped by family with localized names and coverage', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(architectureKeys.health(1, 'baseline'), {
      projectId: 1,
      snapshotId: 's1',
      computedAt: '2026-12-24T00:00:00.000Z',
      metrics: [
        {
          id: 'contract-violation',
          family: 'governance',
          value: 1,
          unit: 'violations',
          status: 'error',
          formulaVersion: 'wai-health-v2',
          thresholds: { warning: 0, error: 0, comparator: 'gt' },
          coverage: { evaluated: 1, total: 1, ratio: 1, degradedReasons: [] },
          basis: { sources: ['contracts', 'graph'] },
          evidenceRefs: [],
          reason: 'forbidden: 1, allowed: 0',
        },
      ],
    });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <HealthPanel projectId={1} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('治理与知识');
    expect(html).toContain('契约违规');
    expect(html).toContain('wai-health-v2');
    expect(html).toContain('coverage 1/1');
  });

  it('renders runtime evidence pending proposals with approve/reject actions and guided form', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(architectureKeys.runtimeProposals(1, 'pending'), {
      items: [
        {
          proposalId: 'p1',
          subjectRef: 'module:mod:core',
          predicate: 'runtime-entrypoint',
          objectRef: null,
          location: 'cmd:pnpm dev',
          confidence: 0.9,
          rationale: 'confirmed by user',
          sourceSessionId: null,
          sourceHarness: null,
          createdBy: 'project-token',
          status: 'pending',
          createdAt: '2026-12-23T00:00:00.000Z',
          decidedAt: null,
          decidedBy: null,
          decisionReason: null,
          approvedEvidenceId: null,
        },
      ],
      counts: { pending: 1, approved: 0, rejected: 0 },
    });
    client.setQueryData(architectureKeys.runtimeEvidence(1), { snapshotId: 's1', stale: false, items: [], nextCursor: null });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <ToastProvider>
            <RuntimeEvidencePanel projectId={1} />
          </ToastProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('待审提案');
    expect(html).toContain('module:mod:core');
    expect(html).toContain('批准');
    expect(html).toContain('拒绝');
    expect(html).toContain('提交待审');
  });

  it('renders audit outcome tiles and recent audit checks', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(architectureKeys.auditOutcomes(1, 'baseline'), {
      projectId: 1,
      workspaceId: 'baseline',
      computedAt: '2026-12-22T01:00:00.000Z',
      hooks: { checks: 4, blocked: 2, interceptionRate: 0.5, lastCheckedAt: '2026-12-22T01:00:00.000Z', lastBlockedAt: '2026-12-22T01:00:00.000Z', blockedCheckIds: [] },
      checks: { total: 5, blocked: 2, byTrigger: { hook: 4, cli: 1 }, lastCheckAt: '2026-12-22T01:00:00.000Z' },
      codeFix: { rate: 0.75, resolved: 3, stillOpen: 1, newViolations: 1, previousCheckId: 'a', latestCheckId: 'b', reasonCode: null },
      proposals: { total: 3, pending: 1, accepted: 1, rejected: 1, deferred: 0, acceptanceRate: 0.5 },
      recent: [
        {
          checkId: 'c1',
          at: '2026-12-22T01:00:00.000Z',
          trigger: 'hook',
          scopeKind: 'changed',
          blocked: true,
          snapshotId: 's1',
          evaluatedRules: 2,
          violations: 2,
          observations: 0,
          insufficientEvidence: 0,
          suppressedByException: 0,
          resolved: null,
          stillOpen: null,
          newViolations: null,
        },
      ],
    });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <AuditOutcomesPanel projectId={1} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('审计成效');
    expect(html).toContain('Hook 拦截次数');
    expect(html).toContain('75%');
    expect(html).toContain('已拦截');
  });

  it('renders a single empty-state hint for audit outcomes when no checks were recorded', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(architectureKeys.auditOutcomes(1, 'baseline'), {
      projectId: 1,
      workspaceId: 'baseline',
      computedAt: '2026-12-22T01:00:00.000Z',
      hooks: { checks: 0, blocked: 0, interceptionRate: null, lastCheckedAt: null, lastBlockedAt: null, blockedCheckIds: [] },
      checks: { total: 0, blocked: 0, byTrigger: {}, lastCheckAt: null },
      codeFix: { rate: null, resolved: 0, stillOpen: 0, newViolations: 0, previousCheckId: null, latestCheckId: null, reasonCode: 'need-two-full-checks' },
      proposals: { total: 0, pending: 0, accepted: 0, rejected: 0, deferred: 0, acceptanceRate: null },
      recent: [],
    });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <AuditOutcomesPanel projectId={1} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('尚无审计检查记录');
    expect(html).not.toContain('Hook 拦截次数');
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
    expect(html).toContain('自动更新索引');
    expect(html).toContain('高级设置');
    expect(html).toContain('例如 /path/to/my-provider');
  });

  it('shows source snippets option only when semantic review is enabled', () => {
    const settings = {
      architecture: {
        enabled: true,
        cache: { location: 'project', analysisMaxBytes: 1 },
        providers: { extraPaths: [], extraPackages: [], disabled: [] },
        semanticReview: {
          enabled: true,
          sendSourceSnippets: false,
          maxCharsPerFile: 1,
          maxFilesPerRun: 1,
          maxCharsPerRun: 1,
          timeoutMs: 1,
          maxRunsPerHour: 1,
          cacheTtlMs: 1,
          promptVersion: 'v',
        },
        hookContext: { enabled: false, maxChars: 1 },
      },
    } as never;
    const html = renderToString(
      <I18nProvider>
        <GlobalArchitectureSection settings={settings} setSettings={() => {}} dirty={false} />
      </I18nProvider>,
    );
    expect(html).toContain('审查时发送源码片段');
  });
});
