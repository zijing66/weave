#!/usr/bin/env node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const out = { json: false, depth: 12 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--wasm') out.wasm = argv[++i];
    else if (arg === '--file') out.file = argv[++i];
    else if (arg === '--depth') out.depth = Number(argv[++i]) || out.depth;
    else if (arg === '--json') out.json = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.wasm || !args.file) {
  console.error('usage: node scripts/wai-dump-ast.mjs --wasm <grammar.wasm> --file <source> [--depth 12] [--json]');
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreRequire = createRequire(path.join(root, 'packages', 'weave-provider-tree-sitter-core', 'package.json'));
const webTreeSitterCjs = coreRequire.resolve('web-tree-sitter');
const webTreeSitterDir = path.dirname(webTreeSitterCjs);
const { Parser, Language } = await import(pathToFileURL(path.join(webTreeSitterDir, 'tree-sitter.js')).href);

await Parser.init();
const grammarBytes = readFileSync(path.resolve(args.wasm));
const language = await Language.load(new Uint8Array(grammarBytes));
const parser = new Parser();
parser.setLanguage(language);
const source = readFileSync(path.resolve(args.file), 'utf8');
const tree = parser.parse(source);
if (!tree) {
  console.error('parse failed');
  process.exit(1);
}

function serialize(node, depth = 0) {
  const fields = [];
  for (let i = 0; i < (node.childCount ?? 0); i += 1) {
    const field = node.fieldNameForChild?.(i);
    if (field) fields.push(`${field}:${i}`);
  }
  return {
    type: node.type,
    text: node.text.length > 120 ? `${node.text.slice(0, 117)}...` : node.text,
    startIndex: node.startIndex,
    endIndex: node.endIndex,
    startPosition: { row: node.startPosition.row, column: node.startPosition.column },
    endPosition: { row: node.endPosition.row, column: node.endPosition.column },
    hasError: Boolean(node.hasError),
    isError: Boolean(node.isError),
    isMissing: Boolean(node.isMissing),
    fields: fields.length > 0 ? fields : undefined,
    children: depth >= args.depth ? [] : node.namedChildren.map((child) => serialize(child, depth + 1)),
  };
}

const serialized = serialize(tree.rootNode);
console.log(
  args.json
    ? JSON.stringify(serialized, null, 2)
    : JSON.stringify({ type: serialized.type, hasError: serialized.hasError, children: serialized.children }, null, 2),
);
tree.delete();
