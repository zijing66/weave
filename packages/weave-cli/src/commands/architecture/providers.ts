import {
  installProvider,
  installProviderTool,
  printProvidersList,
  removeProvider,
  removeProviderTool,
  updateProvider,
  verifyProvider,
} from './install.js';
import { withCliArchitecture } from './shared.js';
import { t } from '../../i18n/index.js';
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
    { name: 'offline', description: 'flag.arch.providers.offline', type: 'string' },
  ],
  async action(ctx) {
    const spec = ctx.positional[0];
    if (!spec && typeof ctx.flags.offline !== 'string') {
      console.error('usage: weave arch providers install <pkg[@version] | ./local.tgz> | --offline <lock.json>');
      process.exitCode = 1;
      return;
    }
    const code = await installProvider(spec ?? '', {
      registry: typeof ctx.flags.registry === 'string' ? ctx.flags.registry : undefined,
      saveExact: ctx.flags.saveExact === true,
      dryRun: ctx.flags.dryRun === true,
      offline: typeof ctx.flags.offline === 'string' ? ctx.flags.offline : undefined,
    });
    if (code !== 0) process.exitCode = code;
  },
};

export const installProviderToolCommand: Command = {
  name: 'install-tool',
  description: 'cmd.arch.providers.installTool.desc',
  maxPositionals: 1,
  options: [
    { name: 'provider', description: 'flag.arch.providers.installTool.provider', type: 'string' },
    { name: 'archive', description: 'flag.arch.providers.installTool.archive', type: 'string' },
    { name: 'download', description: 'flag.arch.providers.installTool.download', type: 'boolean', default: false },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
  ],
  async action(ctx) {
    const bin = ctx.positional[0];
    if (!bin) {
      console.error('usage: weave arch providers install-tool <bin> --archive <path> | --download');
      process.exitCode = 1;
      return;
    }
    const code = await installProviderTool(bin, {
      providerId: typeof ctx.flags.provider === 'string' ? ctx.flags.provider : undefined,
      archivePath: typeof ctx.flags.archive === 'string' ? ctx.flags.archive : undefined,
      allowDownload: ctx.flags.download === true,
      json: ctx.flags.json === true,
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

export const removeProviderToolCommand: Command = {
  name: 'remove-tool',
  description: 'cmd.arch.providers.removeTool.desc',
  maxPositionals: 1,
  options: [{ name: 'json', description: 'flag.arch.json', type: 'boolean', default: false }],
  async action(ctx) {
    const bin = ctx.positional[0];
    if (!bin) {
      console.error('usage: weave arch providers remove-tool <bin>');
      process.exitCode = 1;
      return;
    }
    const code = await removeProviderTool(bin, { json: ctx.flags.json === true });
    if (code !== 0) process.exitCode = code;
  },
};

export const updateProviderCommand: Command = {
  name: 'update',
  description: 'cmd.arch.providers.update.desc',
  maxPositionals: 1,
  options: [
    { name: 'registry', description: 'flag.arch.providers.registry', type: 'string' },
    { name: 'dry-run', description: 'flag.arch.providers.dryRun', type: 'boolean', default: false },
    { name: 'latest', description: 'flag.arch.providers.latest', type: 'boolean', default: false },
  ],
  async action(ctx) {
    const name = ctx.positional[0];
    const code = await updateProvider(name, {
      registry: typeof ctx.flags.registry === 'string' ? ctx.flags.registry : undefined,
      dryRun: ctx.flags.dryRun === true,
      latest: ctx.flags.latest === true,
    });
    if (code !== 0) process.exitCode = code;
  },
};

export const probeProviderCommand: Command = {
  name: 'probe',
  description: 'cmd.arch.providers.probe.desc',
  maxPositionals: 1,
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'file', description: 'flag.arch.providers.probeFile', type: 'string' },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
  ],
  async action(ctx) {
    const fileArg = typeof ctx.flags.file === 'string' && ctx.flags.file ? ctx.flags.file : ctx.positional[0];
    const files = fileArg ? fileArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (files.length === 0) {
      console.error('usage: weave arch providers probe --project <path> --file <file1,file2>');
      process.exitCode = 1;
      return;
    }
    await withCliArchitecture(
      String(ctx.flags.project ?? process.cwd()),
      async ({ projectId, service }) => {
        const result = await service.workspaceOps.probeProvider(projectId, files);
        if (ctx.flags.json === true) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const results = (result.results as Array<Record<string, unknown>>) ?? [];
        const errors = (result.errors as Array<Record<string, unknown>>) ?? [];
        console.log(t('out.arch.providers.probeSummary', { results: results.length, errors: errors.length }));
        for (const item of results) {
          const content = item.result as Record<string, unknown> | undefined;
          const symbols = Array.isArray(content?.symbols) ? content.symbols.length : 0;
          const edges = Array.isArray(content?.edges) ? content.edges.length : 0;
          console.log(
            t('out.arch.providers.probeItem', {
              file: String(item.file),
              provider: `${String(item.providerId)}@${String(item.providerVersion)}`,
              symbols,
              edges,
            }),
          );
        }
        for (const item of errors) {
          console.log(`${String(item.file)}: ${String(item.error)}${item.providerId ? ` (${String(item.providerId)})` : ''}`);
        }
      },
      { needCache: true },
    );
  },
};

export const verifyProviderCommand: Command = {
  name: 'verify',
  description: 'cmd.arch.providers.verify.desc',
  maxPositionals: 1,
  options: [{ name: 'json', description: 'flag.arch.json', type: 'boolean', default: false }],
  async action(ctx) {
    const target = ctx.positional[0];
    if (!target) {
      console.error('usage: weave arch providers verify <packageName | dir | .tgz>');
      process.exitCode = 1;
      return;
    }
    const code = await verifyProvider(target, { json: ctx.flags.json === true });
    if (code !== 0) process.exitCode = code;
  },
};

export const providersCommand: Command = {
  name: 'providers',
  description: 'cmd.arch.providers.desc',
  subcommands: [
    listProvidersCommand,
    installProviderCommand,
    installProviderToolCommand,
    removeProviderCommand,
    removeProviderToolCommand,
    updateProviderCommand,
    probeProviderCommand,
    verifyProviderCommand,
  ],
  async action() {
    console.error('usage: weave arch providers <list|install|install-tool|remove|remove-tool|update|probe|verify>');
    process.exitCode = 1;
  },
};
