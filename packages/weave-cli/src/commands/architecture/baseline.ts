import { mkdir, lstat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderBaselineMarkdown, runBaseline, writeBaselineProposals } from '@weavecode/server';
import { t } from '../../i18n/index.js';
import type { Command } from '../../parser.js';

export const baselineCommand: Command = {
  name: 'baseline',
  description: 'cmd.arch.baseline.desc',
  options: [
    {
      name: 'project',
      description: 'flag.arch.project',
      type: 'string',
      default: process.cwd(),
    },
    {
      name: 'out',
      description: 'flag.arch.out',
      type: 'string',
    },
    {
      name: 'json',
      description: 'flag.arch.json',
      type: 'boolean',
      default: false,
    },
    {
      name: 'write',
      description: 'flag.arch.write',
      type: 'boolean',
      default: false,
    },
  ],

  async action(ctx) {
    const project = path.resolve(String(ctx.flags.project ?? process.cwd()));
    const json = ctx.flags.json === true;
    const write = ctx.flags.write === true;
    const outFlag = typeof ctx.flags.out === 'string' ? ctx.flags.out.trim() : '';

    try {
      const st = await lstat(project);
      if (!st.isDirectory()) throw new Error(`not a directory: ${project}`);
      const report = await runBaseline(project);

      if (write) {
        const result = await writeBaselineProposals(project, report);
        console.error(
          t('out.arch.baseline.written', {
            written: result.written.length,
            skipped: result.skipped.length,
            dir: result.dir,
          }),
        );
      }

      if (outFlag) {
        const outDir = path.resolve(process.cwd(), outFlag);
        await mkdir(outDir, { recursive: true });
        const jsonPath = path.join(outDir, 'baseline.json');
        const mdPath = path.join(outDir, 'baseline.md');
        await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
        await writeFile(mdPath, renderBaselineMarkdown(report), 'utf-8');
        if (!json) console.log(`${jsonPath}\n${mdPath}`);
      }

      if (json) console.log(JSON.stringify(report, null, 2));
      else if (!outFlag) console.log(renderBaselineMarkdown(report));
    } catch (error) {
      console.error(
        t('out.arch.baseline.failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      process.exitCode = 1;
    }
  },
};
