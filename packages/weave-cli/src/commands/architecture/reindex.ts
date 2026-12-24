import { withCliArchitecture } from './shared.js';
import { t } from '../../i18n/index.js';
import type { Command } from '../../parser.js';

export const reindexCommand: Command = {
  name: 'reindex',
  description: 'cmd.arch.reindex.desc',
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'full', description: 'flag.arch.full', type: 'boolean', default: false },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
  ],
  async action(ctx) {
    const project = String(ctx.flags.project ?? process.cwd());
    const json = ctx.flags.json === true;
    const mode = ctx.flags.full === true ? 'full' : 'incremental';
    await withCliArchitecture(project, async ({ projectId, service }) => {
      const result = await service.indexAndWait(projectId, mode);
      const providers = (await service.queries.providers(projectId)) as {
        providers?: Array<{ id: string; status: string }>;
      };
      const activeProviders = (providers.providers ?? [])
        .filter((p) => p.status === 'available' || p.status === 'degraded')
        .map((p) => p.id)
        .sort();
      const payload = {
        snapshotId: result.snapshotId,
        status: result.status,
        counts: result.stats,
        providerSet: activeProviders,
        durationMs: result.stats.durationMs,
      };
      if (json) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(
          t('out.arch.index.done', {
            snapshotId: result.snapshotId,
            status: result.status,
            files: result.stats.filesIndexed,
            symbols: result.stats.symbols,
            edges: result.stats.edges,
          }),
        );
      }
    });
  },
};
