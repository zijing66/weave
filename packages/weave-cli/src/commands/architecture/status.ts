import { withCliArchitecture } from './shared.js';
import { t } from '../../i18n/index.js';
import type { Command } from '../../parser.js';

export const archStatusCommand: Command = {
  name: 'status',
  description: 'cmd.arch.status.desc',
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
  ],
  async action(ctx) {
    const project = String(ctx.flags.project ?? process.cwd());
    const json = ctx.flags.json === true;
    await withCliArchitecture(
      project,
      async ({ projectId, service }) => {
        const status = await service.queries.status(projectId, { lazy: false });
        if (json) console.log(JSON.stringify(status, null, 2));
        else {
          const index = (status as { index?: { state?: string; activeSnapshotId?: string | null } }).index;
          console.log(
            t('out.arch.status.line', {
              state: index?.state ?? 'empty',
              snapshotId: index?.activeSnapshotId ?? '-',
            }),
          );
        }
      },
      { needCache: true },
    ).then((result) => {
      if (result !== null) return;
      if (!json) console.log('not-indexed');
      else console.log(JSON.stringify({ status: 'not-indexed' }));
    });
  },
};
