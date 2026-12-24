# @weavecode/weave-provider-tree-sitter-core

Shared tree-sitter syntax Provider core for WAI architecture Providers.

Language packages provide a pinned grammar `.wasm` file and a `LanguageSpec`; this package handles
grammar loading, traversal, symbol/edge extraction, workspace boundaries and the WAI Provider protocol.

Syntax-only Providers must never emit cross-file `calls`/`references`/`extends`/`implements`/`instantiates`
as `resolved`; those edges are emitted as `unresolved` candidates for later semantic providers.
