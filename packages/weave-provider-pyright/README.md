# @weavecode/weave-provider-pyright

Minimal LSP manifest Provider for Python. The weave server resolves `pyright` from this package's dependencies and launches `pyright-langserver --stdio` through the generic LSP adapter.

Install with `weave arch providers install @weavecode/weave-provider-pyright`, or point `architecture.providers.extraPaths` at this directory during development.
