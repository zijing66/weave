import ts from 'typescript';
import { readPackageVersion, runProviderServer } from '@weavecode/weave-provider-sdk';
import { analyzeWorkspace, clearProgramCache, type AnalyzeRequest } from './analyze.js';

const capabilities = {
  features: ['symbols', 'imports', 'exports', 'extends', 'implements', 'calls', 'references', 'instantiates', 'diagnostics'],
  incremental: true,
  workspaceIsolation: true,
  workspaceIndex: true,
};

runProviderServer({
  id: 'typescript',
  version: readPackageVersion(import.meta.url),
  capabilities,
  limits: { maxFileBytes: 2_097_152, maxFilesPerRequest: 200 },
  analysisLevel: 'static-semantic',
  onInitialize: () => clearProgramCache(),
  detect: ({ workspaceRoot }) => {
    const hasTsconfig = ts.findConfigFile(workspaceRoot, ts.sys.fileExists, 'tsconfig.json') !== undefined;
    return {
      available: true,
      analysisLevel: hasTsconfig ? 'static-semantic' : 'syntax',
      reasons: hasTsconfig ? [] : [{ code: 'no-tsconfig', message: 'No tsconfig.json; semantic analysis falls back to syntax' }],
      environment: { typescript: ts.version },
    };
  },
  analyze: ({ request, workspaceRoot, workspaceId }) =>
    analyzeWorkspace(
      { ...(request as unknown as AnalyzeRequest), workspaceId: (request.workspaceId ?? workspaceId) || 'baseline' },
      workspaceRoot,
    ),
  onShutdown: () => clearProgramCache(),
});
