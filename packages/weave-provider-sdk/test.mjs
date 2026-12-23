import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isInsideWorkspace, readWorkspaceFile, stableSymbolKey } from './dist/index.js';

test('stableSymbolKey is deterministic and provider-scoped', () => {
  assert.equal(stableSymbolKey('typescript', 'file', 'a.ts'), stableSymbolKey('typescript', 'file', 'a.ts'));
  assert.notEqual(stableSymbolKey('typescript', 'file', 'a.ts'), stableSymbolKey('python', 'file', 'a.ts'));
});

test('readWorkspaceFile stays inside workspace and honors size limit', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-provider-sdk-'));
  try {
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
    assert.equal(isInsideWorkspace(root, path.join(root, 'src/a.ts')), true);
    assert.equal(isInsideWorkspace(root, path.join(root, '..')), false);
    assert.equal(readWorkspaceFile(root, 'src/a.ts'), 'export const a = 1;\n');
    assert.equal(readWorkspaceFile(root, '../outside.ts'), null);
    assert.equal(readWorkspaceFile(root, 'src/a.ts', 4), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
