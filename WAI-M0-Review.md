# WAI M0 Review Report

- Date: 2026-12-22
- Scope: WAI-M0-01..07 — `weave arch baseline` read-only CLI
- Baseline artifacts:
  - `WAI-M0-Baseline.json` (deterministic JSON)
  - `WAI-M0-Baseline.md` (human-readable Markdown)

## Baseline Facts (weave repo)

- Files scanned: 2799
- Packages: 11 (root + workspace packages; includes `.claude/skills/archify` via package.json)
- Package edges: 22 (16 dependency + 6 tsconfig reference)
- tsconfig aliases: 3 (from `packages/weave-server/web/tsconfig.json`)
- Import edges: 12777 (7703 resolved, 5061 external, 13 unresolved)
- Documents: 30 (`CLAUDE.md`, `CLAUDE.local.md`, `docs/ARCHITECTURE*.md`, `docs/DECISIONS.md`, `SKILL.md`)
- Module candidates: 11 (all `status: proposed`)
- Rule candidates: 5 (all `status: proposed`, docRefs point to existing headings/quotes)
- Environment: node v24.19.0, git 2.48.1.windows.1, npm 11.17.0, pnpm 11.8.0
- Truncated: false; warnings: none

## Behavior Verified

- Read-only default: prints Markdown to stdout; no daemon, no `weave.db`, no `.weave/architecture/cache`.
- `--json`: deterministic report (modulo `generatedAt`), all conclusions carry `path:line` evidence.
- `--out <dir>`: writes `baseline.json` + `baseline.md` relative to cwd.
- `--write`: writes only `.weave/architecture/proposals/*.yaml` (`projectId: null`, `status: proposed`, `source: baseline-scan`), never overwrites existing files.
- Non-git fallback walk, `.weave`/`node_modules`/`dist` exclusion, symlink containment, file cap/truncation covered by tests.
- TypeScript: root `npx tsc -b`; per-package/web `npx tsc --noEmit` passed.
- Tests: `packages/weave-server/src/daemon/architecture/baseline/__tests__/baseline.test.ts` (4), `packages/weave-cli/src/__tests__/architecture-baseline.test.ts` (5), existing `command-contract.test.ts` updated and passing.

## Known M0 Limitations

- No cache DB / snapshot / Provider platform / TS semantic analysis / LSP / SCIP (M1 / M1.5).
- Import graph is lightweight lexical scanning (no TS Compiler API); dynamic/non-literal specifiers are not resolved.
- Linked/nested-repo boundaries are not traversed in M0 (skipped as boundaries).
- Rule candidates are proposed drafts only; no rule engine or approval UI yet (M2).
- `--write` drafts are untrusted scan output with `projectId: null` until reviewed/bound by M2 KnowledgeService.

## Next

- Proceed with M1a (cache DB schema/snapshot/builtin-basic/daemon REST/SSE/init-uninstall) then M1b (Provider platform + `@weavecode/weave-provider-typescript`), per `WAI-Implementation-Plan.md`.
