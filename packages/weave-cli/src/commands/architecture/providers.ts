import { installProvider, printProvidersList, removeProvider } from './install.js';
import type { Command } from '../../parser.js';

export const listProvidersCommand: Command = {
  name: 'list',
  description: 'cmd.arch.providers.list.desc',
  options: [{ name: 'json', description: 'flag.arch.json', type: 'boolean', default: false }],
  async action(ctx) {
    await printProvidersList(ctx.flags.json === true);
  },
};

export const installProviderCommand: Command = {
  name: 'install',
  description: 'cmd.arch.providers.install.desc',
  maxPositionals: 1,
  options: [
    { name: 'registry', description: 'flag.arch.providers.registry', type: 'string' },
    { name: 'save-exact', description: 'flag.arch.providers.saveExact', type: 'boolean', default: false },
    { name: 'dry-run', description: 'flag.arch.providers.dryRun', type: 'boolean', default: false },
  ],
  async action(ctx) {
    const spec = ctx.positional[0];
    if (!spec) {
      console.error('usage: weave arch providers install <pkg[@version] | ./local.tgz>');
      process.exitCode = 1;
      return;
    }
    const code = await installProvider(spec, {
      registry: typeof ctx.flags.registry === 'string' ? ctx.flags.registry : undefined,
      saveExact: ctx.flags.saveExact === true,
      dryRun: ctx.flags.dryRun === true,
    });
    if (code !== 0) process.exitCode = code;
  },
};

export const removeProviderCommand: Command = {
  name: 'remove',
  description: 'cmd.arch.providers.remove.desc',
  maxPositionals: 1,
  options: [{ name: 'dry-run', description: 'flag.arch.providers.dryRun', type: 'boolean', default: false }],
  async action(ctx) {
    const name = ctx.positional[0];
    if (!name) {
      console.error('usage: weave arch providers remove <packageName>');
      process.exitCode = 1;
      return;
    }
    const code = await removeProvider(name, { dryRun: ctx.flags.dryRun === true });
    if (code !== 0) process.exitCode = code;
  },
};

export const providersCommand: Command = {
  name: 'providers',
  description: 'cmd.arch.providers.desc',
  subcommands: [listProvidersCommand, installProviderCommand, removeProviderCommand],
  async action() {
    console.error('usage: weave arch providers <list|install|remove>');
    process.exitCode = 1;
  },
};
