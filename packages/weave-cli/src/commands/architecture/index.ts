import { baselineCommand } from './baseline.js';
import { indexCommand } from './index-cmd.js';
import { reindexCommand } from './reindex.js';
import { archStatusCommand } from './status.js';
import { providersCommand } from './providers.js';
import { archCheckCommand } from './check.js';
import { archHookCommand } from './hook.js';
import { archChangeContextCommand, archExploreCommand, archImpactCommand } from './explore.js';
import type { Command } from '../../parser.js';

export const archCommand: Command = {
  name: 'arch',
  description: 'cmd.arch.desc',
  subcommands: [
    baselineCommand,
    indexCommand,
    archStatusCommand,
    reindexCommand,
    providersCommand,
    archCheckCommand,
    archHookCommand,
    archExploreCommand,
    archImpactCommand,
    archChangeContextCommand,
  ],
};
