# @weavecode/weave-provider-sdk

SDK for WAI JSON-RPC Providers. Provides the standard protocol server loop, request/response types, safe workspace file helpers and deterministic symbol keys. LSP providers need only a `package.json` manifest and do not need this SDK.

```ts
import { runProviderServer, readPackageVersion } from '@weavecode/weave-provider-sdk';

runProviderServer({
  id: 'my-language',
  version: readPackageVersion(import.meta.url),
  capabilities: { features: ['symbols', 'imports', 'diagnostics'], incremental: true, workspaceIsolation: true },
  analysisLevel: 'syntax',
  analyze: async ({ request }) => ({ files: await analyzeFiles(request.files) }),
});
```
