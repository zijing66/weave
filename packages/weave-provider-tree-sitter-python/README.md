# @weavecode/weave-provider-tree-sitter-python

Syntax-only Python Provider for WAI using a pinned tree-sitter grammar.

It extracts module/class/function/method symbols, import specifiers and call candidates. Cross-file
semantic resolution is intentionally left to a semantic Provider (Pyright/LSP/SCIP); syntax results
never claim cross-file `resolved` calls.
