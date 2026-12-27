import { execFileSync } from 'node:child_process';
import { withCliArchitecture } from './shared.js';
import { t } from '../../i18n/index.js';
import type { Command } from '../../parser.js';

function changedFilesOf(project: string, base?: string): string[] | null {
  try {
    if (base) {
      const diff = execFileSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`], {
        cwd: project,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      });
      return [...new Set(diff.split('\0').map((s) => s.trim()).filter(Boolean))];
    }
    const diff = execFileSync('git', ['diff', '--name-only', 'HEAD'], {
      cwd: project,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: project,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    return [...new Set(`${diff}\n${untracked}`.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
  } catch {
    return null;
  }
}

export const archCheckCommand: Command = {
  name: 'check',
  description: 'cmd.arch.check.desc',
  options: [
    { name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() },
    { name: 'json', description: 'flag.arch.json', type: 'boolean', default: false },
    { name: 'strict', description: 'flag.arch.check.strict', type: 'boolean', default: false },
    { name: 'strict-evidence', description: 'flag.arch.check.strictEvidence', type: 'boolean', default: false },
    { name: 'changed', description: 'flag.arch.check.changed', type: 'boolean', default: false },
    { name: 'base', description: 'flag.arch.check.base', type: 'string' },
    { name: 'require-fresh', description: 'flag.arch.check.requireFresh', type: 'boolean', default: false },
    { name: 'reindex', description: 'flag.arch.check.reindex', type: 'boolean', default: false },
    { name: 'rule', description: 'flag.arch.check.rule', type: 'string' },
  ],
  async action(ctx) {
    const project = String(ctx.flags.project ?? process.cwd());
    const json = ctx.flags.json === true;
    const strict = ctx.flags.strict === true;
    const strictEvidence = ctx.flags.strictEvidence === true;
    const changed = ctx.flags.changed === true;
    const base = typeof ctx.flags.base === 'string' && ctx.flags.base.trim() ? ctx.flags.base.trim() : undefined;
    const requireFresh = ctx.flags.requireFresh === true;
    const reindex = ctx.flags.reindex === true;
    const ruleId = typeof ctx.flags.rule === 'string' && ctx.flags.rule ? ctx.flags.rule : undefined;
    const scoped = changed || Boolean(base);
    let scopeFiles: string[] | undefined;
    if (scoped) {
      const files = changedFilesOf(project, base);
      if (files === null) {
        console.error(t(base ? 'out.arch.check.badBase' : 'out.arch.check.notGit', { base: base ?? '' }));
        process.exitCode = 1;
        return;
      }
      if (files.length === 0) {
        if (json) console.log(JSON.stringify({ changed: true, files: [], violations: [], observations: [], insufficientEvidence: [] }));
        else console.log(t('out.arch.check.clean'));
        return;
      }
      scopeFiles = files;
    }
    await withCliArchitecture(
      project,
      async ({ projectId, service }) => {
        if (reindex) await service.indexAndWait(projectId, 'incremental');
        const result = await service.checkRules(projectId, {
          ruleIds: ruleId ? [ruleId] : undefined,
          scope: scopeFiles ? { files: scopeFiles } : undefined,
          includeObservations: true,
          requireFresh,
        });
        if (
          ruleId &&
          !result.evaluatedRuleIds.includes(ruleId) &&
          !result.notApplicableRuleIds.includes(ruleId)
        ) {
          console.error(t('out.arch.check.ruleNotFound', { rule: ruleId }));
          process.exitCode = 1;
          return;
        }
        const freshness = result.freshness;
        const freshnessBlocked = requireFresh && freshness?.state !== 'fresh';
        const blocked =
          result.violations.length > 0 ||
          (strict && result.observations.length > 0) ||
          (strictEvidence && result.insufficientEvidence.length > 0) ||
          freshnessBlocked;
        try {
          await service.workspaceOps.recordAuditCheck(projectId, result, {
            trigger: process.env.WEAVE_ARCH_HOOK === '1' ? 'hook' : 'cli',
            scopeKind: scoped ? 'changed' : ruleId ? 'rules' : 'full',
            blocked,
          });
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
        }
        if (json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            t('out.arch.check.summary', {
              violations: result.violations.length,
              observations: result.observations.length,
              insufficient: result.insufficientEvidence.length,
            }),
          );
          if (freshness) {
            console.log(t('out.arch.check.freshness', { state: freshness.state, reason: freshness.reason ?? '-' }));
          }
          for (const v of result.violations) console.log(`ERROR ${v.ruleId} ${v.subjectRef}: ${v.message}`);
          for (const v of result.observations) console.log(`WARN ${v.ruleId} ${v.subjectRef}: ${v.message}`);
          for (const s of result.suppressedByException) {
            console.log(`SUPPRESSED ${s.ruleId} ${s.subjectRef} by ${s.exceptionId} (expires ${s.expiresAt ?? 'never'}): ${s.reason}`);
          }
          for (const e of result.expiredExceptions ?? []) {
            console.log(`EXPIRED ${e.exceptionId} for ${e.ruleId} (expired ${e.expiresAt ?? '-'}): ${e.reason}`);
          }
          for (const i of result.insufficientEvidence) {
            for (const c of i.candidates) {
              console.log(`INSUFFICIENT ${i.ruleId} ${c.subjectRef}: ${c.why}`);
            }
          }
        }
        if (freshnessBlocked) {
          console.error(
            t('out.arch.check.stale', {
              state: freshness?.state ?? 'unknown',
              reason: freshness?.reason ?? 'unknown',
            }),
          );
        }
        if (blocked) process.exitCode = 1;
      },
      { needCache: !reindex },
    ).then((result) => {
      if (result !== null) return;
      if (process.exitCode !== 1) process.exitCode = 1;
      if (!json) console.error(t('out.arch.check.indexRequired'));
    });
  },
};
