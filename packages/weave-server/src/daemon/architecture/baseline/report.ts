import type { BaselineReport, Evidence } from '@weavecode/core';

function fmtEvidence(ev: Evidence): string {
  return `${ev.file}:${ev.line}`;
}

function fmtRefs(refs: Array<{ file: string; section?: string; quote?: string }>): string {
  if (refs.length === 0) return '-';
  return refs
    .map((r) => `${r.file}${r.section ? ` ${r.section}` : ''}${r.quote ? ` 「${r.quote}」` : ''}`)
    .join('；');
}

export function renderBaselineMarkdown(report: BaselineReport): string {
  const out: string[] = [];
  out.push('# Architecture Baseline Report');
  out.push('');
  out.push(`- Project: ${report.projectRoot}`);
  out.push(`- Generated: ${report.generatedAt}`);
  out.push(`- Schema: ${report.schemaVersion}`);
  out.push(`- Files scanned: ${report.counts.files}`);
  out.push(`- Packages: ${report.counts.packages}`);
  out.push(`- Package edges: ${report.counts.packageEdges}`);
  out.push(`- Import edges: ${report.counts.importEdges}`);
  out.push(`- Documents: ${report.counts.docs}`);
  out.push(`- Module candidates: ${report.counts.moduleCandidates}`);
  out.push(`- Truncated: ${report.truncated ? 'yes' : 'no'}`);
  out.push('');

  out.push('## Packages');
  out.push('');
  if (report.packages.length === 0) out.push('No package.json found.');
  for (const pkg of report.packages) {
    out.push(
      `- ${pkg.name}${pkg.version ? `@${pkg.version}` : ''} (${pkg.root}) — evidence: ${fmtEvidence(pkg.evidence)}`,
    );
  }
  out.push('');

  out.push('## Package Edges');
  out.push('');
  if (report.packageEdges.length === 0) out.push('No workspace package edges.');
  for (const edge of report.packageEdges) {
    out.push(`- ${edge.from} -> ${edge.to} [${edge.kind}] — evidence: ${fmtEvidence(edge.evidence)}`);
  }
  out.push('');

  out.push('## tsconfig Aliases');
  out.push('');
  if (report.tsconfigAliases.length === 0) out.push('No tsconfig paths aliases.');
  for (const alias of report.tsconfigAliases) {
    out.push(
      `- ${alias.alias} -> ${alias.targets.join(', ')} (${alias.file}) — evidence: ${fmtEvidence(alias.evidence)}`,
    );
  }
  out.push('');

  out.push('## Key Files');
  out.push('');
  if (report.keyFiles.length === 0) out.push('No key files found.');
  for (const key of report.keyFiles) out.push(`- [${key.kind}] ${key.file}`);
  out.push('');

  out.push('## Documentation');
  out.push('');
  if (report.docRefs.length === 0) out.push('No architecture documents found.');
  for (const doc of report.docRefs) {
    out.push(`- ${doc.file} (${doc.lineCount} lines, ${doc.headings.length} headings)`);
    for (const heading of doc.headings.slice(0, 30)) {
      out.push(`  - ${doc.file}:${heading.line} ${'#'.repeat(heading.level)} ${heading.text}`);
    }
  }
  out.push('');

  out.push('## Import Graph');
  out.push('');
  const resolved = report.importEdges.filter((e) => e.resolution === 'resolved').length;
  const external = report.importEdges.filter((e) => e.resolution === 'external').length;
  const unresolved = report.importEdges.filter((e) => e.resolution === 'unresolved').length;
  out.push(`- resolved: ${resolved}`);
  out.push(`- external: ${external}`);
  out.push(`- unresolved: ${unresolved}`);
  for (const edge of report.importEdges.filter((e) => e.resolution === 'unresolved').slice(0, 30)) {
    out.push(
      `- ${edge.from} -> ${edge.specifier} [${edge.kind}${edge.typeOnly ? ', type-only' : ''}] — evidence: ${fmtEvidence(edge.evidence)}`,
    );
  }
  out.push('');

  out.push('## Module Candidates');
  out.push('');
  if (report.moduleCandidates.length === 0) out.push('No module candidates.');
  for (const c of report.moduleCandidates) {
    out.push(
      `- ${c.name} (${c.kind}, ${c.fileCount} files) — status: ${c.status}, evidence: ${fmtEvidence(c.evidence)}`,
    );
  }
  out.push('');

  out.push('## Rule Candidates');
  out.push('');
  for (const rule of report.ruleCandidates) {
    out.push(`- ${rule.id}: ${rule.title} — status: ${rule.status}, docRefs: ${fmtRefs(rule.docRefs)}`);
  }
  out.push('');

  out.push('## Environment');
  out.push('');
  out.push(
    `- node ${report.envProbe.node.version} (${report.envProbe.node.platform}/${report.envProbe.node.arch})`,
  );
  for (const tool of report.envProbe.tools) {
    out.push(`- ${tool.name}: ${tool.available ? tool.version ?? 'available' : 'missing'}`);
  }
  out.push('');

  if (report.warnings.length > 0) {
    out.push('## Warnings');
    out.push('');
    for (const warning of report.warnings) out.push(`- ${warning}`);
    out.push('');
  }
  return out.join('\n');
}
