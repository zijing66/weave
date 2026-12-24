# @weavecode/weave-provider-tree-sitter-swift

Syntax-only swift Provider for WAI using a pinned tree-sitter grammar. It extracts symbols, import specifiers and unresolved call candidates. Cross-file semantic resolution is left to a semantic Provider; syntax results never claim cross-file `resolved` calls.
