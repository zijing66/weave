import { readPackageVersion, readWorkspaceFile, runProviderServer } from '@weavecode/weave-provider-sdk';

const PROVIDER_ID = 'example-basic';
const LANGUAGE = 'example';
const MAX_FILE_BYTES = 1024 * 1024;

export function analyzeFile(file, contentHash, content) {
  const lines = content.split(/\r?\n/);
  const symbols = [];
  const edges = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const decl = line.match(/^symbol\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (decl) {
      const name = decl[1];
      symbols.push({
        key: `example_${contentHash.slice(0, 8)}_${lineNo}_${name}`,
        kind: 'function',
        name,
        qualifiedName: name,
        exported: true,
        span: { startLine: lineNo, startColumn: 0, endLine: lineNo, endColumn: line.length },
        signature: line.trim(),
        identityQuality: 'syntax-location-v1',
        origin: 'ast',
        analysisLevel: 'syntax',
      });
    }
    const imp = line.match(/^use\s+([A-Za-z_][A-Za-z0-9_.]*)/);
    if (imp) {
      edges.push({
        relation: 'imports',
        from: { file },
        to: { ref: imp[1] },
        resolution: 'external',
        origin: 'ast',
        analysisLevel: 'syntax',
        evidence: { file, line: lineNo, column: 0 },
      });
    }
  }
  return {
    file,
    contentHash,
    language: LANGUAGE,
    status: 'ok',
    analysisLevel: 'syntax',
    origin: 'ast',
    symbols,
    edges,
    diagnostics: [],
  };
}

const capabilities = {
  features: ['symbols', 'imports', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

runProviderServer({
  id: PROVIDER_ID,
  version: readPackageVersion(import.meta.url),
  capabilities,
  limits: { maxFileBytes: MAX_FILE_BYTES, maxFilesPerRequest: 200 },
  analysisLevel: 'syntax',
  analyze: async ({ request, workspaceRoot, isCancelled }) => {
    const files = [];
    for (const file of request.files ?? []) {
      if (isCancelled()) break;
      const rel = String(file.path ?? '');
      const contentHash = String(file.contentHash ?? '');
      const content = readWorkspaceFile(workspaceRoot, rel, MAX_FILE_BYTES);
      if (content === null) {
        files.push({ file: rel, contentHash, language: LANGUAGE, status: 'skipped', reason: 'read-failed', symbols: [], edges: [] });
      } else {
        files.push(analyzeFile(rel, contentHash, content));
      }
    }
    return {
      workspaceId: request.workspaceId ?? 'baseline',
      files,
      stats: { files: files.length, symbols: 0, edges: 0, elapsedMs: 0 },
      truncated: false,
    };
  },
});
