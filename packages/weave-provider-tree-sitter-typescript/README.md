# @weavecode/weave-provider-tree-sitter-typescript

Opt-in syntax-only TypeScript/JavaScript Provider used to validate the tree-sitter engine against
WAI's existing TypeScript Compiler Provider and builtin-basic fallback.

It is not the default TypeScript Provider: semantic analysis remains the TypeScript Compiler
Provider. Syntax results emit import specifiers and unresolved call candidates only and never claim
cross-file `resolved` calls.
