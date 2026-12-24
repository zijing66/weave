import ts from 'typescript';
import { readPackageVersion, runProviderServer } from '@weavecode/weave-provider-sdk';
import {
  analyzeWorkspace,
  clearProgramCache,
  openWorkspace,
  type AnalyzeRequest,
  type WorkspaceOpenRequest,
} from './analyze.js';

const capabilities = {
  features: ['symbols', 'imports', 'exports', 'extends', 'implements', 'calls', 'references', 'instantiates', 'diagnostics'],
  incremental: true,
  workspaceIsolation: true,
  workspaceIndex: true,
  workspaceManifest: true,
  statefulness: 'workspace-stateful' as const,
};

runProviderServer({
  id: 'typescript',
  version: readPackageVersion(import.meta.url),
  capabilities,
  limits: {
    maxFileBytes: 2_097_152,
    maxFilesPerRequest: 200,
    maxBytesPerRequest: 4_194_304,
    maxResponseBytes: 33_554_432,
  },
  analysisLevel: 'static-semantic',
  onInitialize: () => clearProgramCache(),
  onWorkspaceOpen: async ({ request, workspaceRoot }) => {
    await openWorkspace(request as unknown as WorkspaceOpenRequest, workspaceRoot);
  },
  detect: ({ workspaceRoot }) => {
    const hasTsconfig = ts.findConfigFile(workspaceRoot, ts.sys.fileExists, 'tsconfig.json') !== undefined;
    return {
      available: true,
      analysisLevel: hasTsconfig ? 'static-semantic' : 'syntax',
      reasons: hasTsconfig ? [] : [{ code: 'no-tsconfig', message: 'No tsconfig.json; semantic analysis falls back to syntax' }],
      environment: { typescript: ts.version },
    };
  },
  analyze: ({ request, workspaceId }) =>
    analyzeWorkspace({
      ...(request as unknown as AnalyzeRequest),
      workspaceId: (request.workspaceId ?? workspaceId) || 'baseline',
    }),
  onShutdown: () => clearProgramCache(),
});
