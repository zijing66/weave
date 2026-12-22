import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

test('pyright LSP dependency is installed and exposes the declared bin', () => {
  const manifest = pkg.weave.provider;
  assert.equal(manifest.transport, 'lsp');
  const pyrightPkg = require(`${manifest.lsp.package}/package.json`);
  assert.equal(pyrightPkg.bin[manifest.lsp.bin], 'langserver.index.js');
});
