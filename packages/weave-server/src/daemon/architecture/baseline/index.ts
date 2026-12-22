import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dump as yamlDump } from 'js-yaml';
import type { BaselineProposalDraft, BaselineReport } from '@weavecode/core';
import { buildDocInventory } from './doc-inventory.js';
import { probeEnvironment } from './env-probe.js';
import { buildImportGraph } from './import-graph.js';
import { buildModuleCandidates, buildRuleCandidates } from './module-candidates.js';
import { buildPackageGraph } from './package-graph.js';
import { createWorkspaceReader, scanProjectFiles, type ScanFilesOptions } from './scan-files.js';

export { renderBaselineMarkdown } from './report.js';
export { scanProjectFiles, MAX_BASELINE_FILE_BYTES } from './scan-files.js';

export interface BaselineOptions extends ScanFilesOptions {
  now?: () => Date;
}

export async function runBaseline(rootInput: string, opts: BaselineOptions = {}): Promise<BaselineReport> {
  const root = path.resolve(rootInput);
  const scan = await scanProjectFiles(root, opts);
  const reader = await createWorkspaceReader(root);
  const [packageGraph, docInventory, envProbe] = await Promise.all([
    buildPackageGraph(scan.files, reader),
    buildDocInventory(scan.files, reader),
    probeEnvironment(),
  ]);
  const importGraph = await buildImportGraph(scan.files, reader, packageGraph.tsconfigAliases);
  const moduleCandidates = buildModuleCandidates(packageGraph.packages, scan.files);
  const ruleCandidates = buildRuleCandidates(docInventory.docRefs);
  const warnings = [
    ...new Set([
      ...scan.warnings,
      ...packageGraph.warnings,
      ...importGraph.warnings,
      ...docInventory.warnings,
    ]),
  ].sort();

  return {
    schemaVersion: 1,
    generatedAt: (opts.now?.() ?? new Date()).toISOString(),
    projectRoot: root,
    packages: packageGraph.packages,
    packageEdges: packageGraph.packageEdges,
    tsconfigAliases: packageGraph.tsconfigAliases,
    keyFiles: packageGraph.keyFiles,
    importEdges: importGraph.edges,
    docRefs: docInventory.docRefs,
    moduleCandidates,
    ruleCandidates,
    envProbe,
    counts: {
      files: scan.files.length,
      packages: packageGraph.packages.length,
      packageEdges: packageGraph.packageEdges.length,
      importEdges: importGraph.edges.length,
      docs: docInventory.docRefs.length,
      moduleCandidates: moduleCandidates.length,
    },
    truncated: scan.truncated || importGraph.truncated,
    warnings,
  };
}

function draftsOf(report: BaselineReport): BaselineProposalDraft[] {
  const drafts: BaselineProposalDraft[] = report.moduleCandidates.map((c) => ({
    schemaVersion: 1,
    id: c.id,
    projectId: null,
    kind: 'module',
    status: 'proposed',
    title: c.name,
    summary: `Module candidate from baseline scan (${c.kind}, ${c.fileCount} files).`,
    proposedValue: { root: c.root, kind: c.kind, fileCount: c.fileCount },
    evidenceRefs: [c.evidence],
    docRefs: [],
    source: 'baseline-scan',
    review: { decision: 'pending', actor: null, at: null },
    revision: 1,
  }));
  for (const rule of report.ruleCandidates) {
    drafts.push({
      schemaVersion: 1,
      id: `baseline-rule-${rule.id}`,
      projectId: null,
      kind: 'rule',
      status: 'proposed',
      title: rule.title,
      summary: `Rule suggestion from baseline scan: ${rule.id}.`,
      proposedValue: { ruleId: rule.id, title: rule.title },
      evidenceRefs: [],
      docRefs: rule.docRefs,
      source: 'baseline-scan',
      review: { decision: 'pending', actor: null, at: null },
      revision: 1,
    });
  }
  return drafts;
}

export interface WriteProposalsResult {
  dir: string;
  written: string[];
  skipped: string[];
}

export async function writeBaselineProposals(
  rootInput: string,
  report: BaselineReport,
): Promise<WriteProposalsResult> {
  const root = path.resolve(rootInput);
  const dir = path.join(root, '.weave', 'architecture', 'proposals');
  await mkdir(dir, { recursive: true });
  const written: string[] = [];
  const skipped: string[] = [];
  for (const draft of draftsOf(report)) {
    const content = yamlDump(draft, { noRefs: true, lineWidth: 120, sortKeys: true });
    const file = path.join(dir, `${draft.id}.yaml`);
    const existing = await readFile(file, 'utf-8').catch(() => null);
    if (existing !== null) {
      skipped.push(path.relative(root, file).split(path.sep).join('/'));
      continue;
    }
    await writeFile(file, content, 'utf-8');
    written.push(path.relative(root, file).split(path.sep).join('/'));
  }
  written.sort();
  skipped.sort();
  return { dir, written, skipped };
}
