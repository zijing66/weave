# @weavecode/weave-provider-tree-sitter-go

Syntax-only Go Provider for WAI using a pinned tree-sitter grammar.

It extracts module/function/method/type symbols, import specifiers and call candidates. Cross-file
semantic resolution is left to a semantic Provider (gopls/LSP/SCIP); syntax results never claim
cross-file `resolved` calls.
