import { withCliArchitecture } from './shared.js';
import { t } from '../../i18n/index.js';
import type { Command } from '../../parser.js';

function csvFlag(value: unknown): string[] | undefined {
  if (typeof value !== 'string') return undefined;
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function numberFlag(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

type SummaryKey =
  | 'out.arch.explore.summary'
  | 'out.arch.impact.summary'
  | 'out.arch.changeContext.summary';

function output(json: boolean, result: Record<string, unknown>, summaryKey: SummaryKey, summary: Record<string, string | number | boolean>): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(t(summaryKey, summary));
}

export const archExploreCommand: Command = {
  name: 'explore',
  description: 'cmd.arch.explore.desc',
  maxPositionals: 16,
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
    { name: 'query', description: 'flag.arch.explore.query', type: 'string' },
    { name: 'symbols', description: 'flag.arch.explore.symbols', type: 'string' },
    { name: 'files', description: 'flag.arch.explore.files', type: 'string' },
    { name: 'budget', description: 'flag.arch.explore.budget', type: 'number' },
    { name: 'max-symbols', description: 'flag.arch.explore.maxSymbols', type: 'number' },
    { name: 'max-depth', description: 'flag.arch.explore.maxDepth', type: 'number' },
  ],
  async action(ctx) {
    const project = String(ctx.flags.project ?? process.cwd());
    const json = ctx.flags.json === true;
    const query = typeof ctx.flags.query === 'string' && ctx.flags.query.trim()
      ? ctx.flags.query.trim()
      : ctx.positional.join(' ').trim() || undefined;
    const symbols = csvFlag(ctx.flags.symbols);
    const files = csvFlag(ctx.flags.files);
    const budget = numberFlag(ctx.flags.budget);
    const maxSymbols = numberFlag(ctx.flags.maxSymbols);
    const maxDepth = numberFlag(ctx.flags.maxDepth);
    if (!query && !symbols && !files) {
      console.error(t('out.arch.explore.noInput'));
      process.exitCode = 1;
      return;
    }
    await withCliArchitecture(
      project,
      async ({ projectId, service }) => {
        const result = await service.explore(projectId, {
          ...(query ? { query } : {}),
          ...(symbols ? { symbols } : {}),
          ...(files ? { files } : {}),
          ...(budget !== undefined ? { budgetChars: budget } : {}),
          ...(maxSymbols !== undefined ? { maxSymbols } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        });
        output(json, result, 'out.arch.explore.summary', {
          symbols: Array.isArray(result.symbols) ? result.symbols.length : 0,
          slices: Array.isArray(result.sourceSlices) ? result.sourceSlices.length : 0,
          callers: Array.isArray(result.callers) ? result.callers.length : 0,
          callees: Array.isArray(result.callees) ? result.callees.length : 0,
          paths: Array.isArray(result.callPaths) ? result.callPaths.length : 0,
          snapshot: String(result.snapshotId ?? '-'),
        });
      },
      { needCache: true },
    );
  },
};

export const archImpactCommand: Command = {
  name: 'impact',
  description: 'cmd.arch.impact.desc',
  maxPositionals: 16,
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
    { name: 'files', description: 'flag.arch.impact.files', type: 'string' },
    { name: 'symbols', description: 'flag.arch.impact.symbols', type: 'string' },
    { name: 'budget', description: 'flag.arch.explore.budget', type: 'number' },
    { name: 'max-depth', description: 'flag.arch.explore.maxDepth', type: 'number' },
  ],
  async action(ctx) {
    const project = String(ctx.flags.project ?? process.cwd());
    const json = ctx.flags.json === true;
    const files = csvFlag(ctx.flags.files) ?? (ctx.positional.length > 0 ? ctx.positional : undefined);
    const symbols = csvFlag(ctx.flags.symbols);
    const budget = numberFlag(ctx.flags.budget);
    const maxDepth = numberFlag(ctx.flags.maxDepth);
    if (!files && !symbols) {
      console.error(t('out.arch.impact.noInput'));
      process.exitCode = 1;
      return;
    }
    await withCliArchitecture(
      project,
      async ({ projectId, service }) => {
        const result = await service.impact(projectId, {
          ...(files ? { files } : {}),
          ...(symbols ? { symbols } : {}),
          ...(budget !== undefined ? { budgetChars: budget } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        });
        output(json, result, 'out.arch.impact.summary', {
          direct: Array.isArray(result.direct) ? result.direct.length : 0,
          transitive: Array.isArray(result.transitive) ? result.transitive.length : 0,
          inferred: Array.isArray(result.inferred) ? result.inferred.length : 0,
          tests: Array.isArray(result.tests) ? result.tests.length : 0,
          snapshot: String(result.snapshotId ?? '-'),
        });
      },
      { needCache: true },
    );
  },
};

export const archChangeContextCommand: Command = {
  name: 'change-context',
  description: 'cmd.arch.changeContext.desc',
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
    { name: 'files', description: 'flag.arch.impact.files', type: 'string' },
    { name: 'symbols', description: 'flag.arch.impact.symbols', type: 'string' },
    { name: 'task', description: 'flag.arch.changeContext.task', type: 'string' },
    { name: 'budget', description: 'flag.arch.explore.budget', type: 'number' },
  ],
  async action(ctx) {
    const project = String(ctx.flags.project ?? process.cwd());
    const json = ctx.flags.json === true;
    const files = typeof ctx.flags.files === 'string' ? ctx.flags.files : null;
    const symbols = typeof ctx.flags.symbols === 'string' ? ctx.flags.symbols : null;
    const task = typeof ctx.flags.task === 'string' ? ctx.flags.task : null;
    const budget = numberFlag(ctx.flags.budget);
    await withCliArchitecture(
      project,
      async ({ projectId, service }) => {
        const result = await service.changeContext(projectId, {
          files,
          symbols,
          task,
          ...(budget !== undefined ? { budgetChars: String(budget) } : {}),
        });
        output(json, result, 'out.arch.changeContext.summary', {
          modules: Array.isArray(result.moduleHints) ? result.moduleHints.length : 0,
          symbols: Array.isArray(result.relatedSymbols) ? result.relatedSymbols.length : 0,
          rules: Array.isArray(result.rules) ? result.rules.length : 0,
          contracts: Array.isArray(result.contracts) ? result.contracts.length : 0,
          snapshot: String(result.snapshotId ?? '-'),
        });
      },
      { needCache: true },
    );
  },
};
