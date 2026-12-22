import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('template provider answers initialize/detect/analyze', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-provider-template-'));
  const provider = path.join(path.dirname(fileURLToPath(import.meta.url)), 'provider.js');
  const child = spawn(process.execPath, [provider], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) break;
      lines.push(JSON.parse(buffer.slice(0, idx)));
      buffer = buffer.slice(idx + 1);
    }
  });
  const waitFor = (id) => new Promise((resolve) => {
    const timer = setInterval(() => {
      const hit = lines.find((line) => line.id === id);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      }
    }, 5);
  });
  const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  try {
    writeFileSync(path.join(root, 'a.example'), 'symbol alpha\nuse beta\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, workspace: { root, workspaceId: 'baseline' } } });
    assert.equal((await waitFor(1)).result.protocolVersion, 1);
    send({ jsonrpc: '2.0', id: 2, method: 'detect', params: {} });
    assert.equal((await waitFor(2)).result.available, true);
    send({ jsonrpc: '2.0', id: 3, method: 'analyze', params: { files: [{ path: 'a.example', contentHash: 'a'.repeat(64) }] } });
    const analyzed = (await waitFor(3)).result.files[0];
    assert.equal(analyzed.symbols[0].name, 'alpha');
    assert.equal(analyzed.edges[0].to.ref, 'beta');
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      child.once('exit', resolve);
      setTimeout(resolve, 1000).unref();
    });
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
