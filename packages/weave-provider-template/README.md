# weave-provider-template

Minimal copyable WAI Provider (`wai-jsonrpc`, NDJSON over stdio). No external dependencies and no imports from weave internal packages.

## Create a provider

1. Copy this directory to `packages/weave-provider-<language>`.
2. Update `package.json`:
   - change `name` and `version` (independent semver);
   - change `weave.provider.id`, `languages`, `extensions`, `entry`, and keep `protocolVersion: 1`;
   - keep the package outside the umbrella bundle; install explicitly with `weave arch providers install` or point `architecture.providers.extraPaths` to the directory during development.
3. Replace `analyzeFile(file, contentHash, content)` in `provider.js` with your parser. Return `{ file, contentHash, language, status: 'ok', symbols, edges, diagnostics }`; echo the received `contentHash` unchanged.
4. Keep the protocol shell: `initialize`, `detect`, `analyze`, `$/cancelRequest`, `shutdown`, `exit`; keep workspace path containment and size limits.
5. Run `node --test` and then debug against a project with `weave arch providers probe --project <path> --file <file>`.
6. For iterative development enable `architecture.providers.devWatch` and run `pnpm --filter <your-package> dev` if it has a build step so changes trigger a full reindex automatically.

Symbols use `key`, `kind`, `name`, `span { startLine, startColumn, endLine, endColumn }`, optional `qualifiedName`, `signature`, `container`, `exported`. Edges use `relation`, `from`, `to`, `resolution` (`resolved | external | unresolved | inferred`), and `evidence { file, line, column? }`. Diagnostics are `{ severity, message, line?, column? }`.

Use `WEAVE_PROVIDER_INSPECT=1` before starting daemon to attach Node `--inspect` to Provider child processes.
