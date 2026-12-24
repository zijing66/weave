import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'dist/provider.js');

async function rpc(proc, pending, message) {
  return new Promise((resolve, reject) => {
    const id = message.id;
    if (id !== undefined) pending.set(id, resolve);
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${id}`));
      }
    }, 10000).unref();
  });
}

test('python syntax provider extracts symbols and unresolved candidates', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-ts-python-'));
  try {
    writeFileSync(path.join(root, 'sample.py'), 'import os\nfrom .util import helper\nfrom fastapi import FastAPI\napp = FastAPI()\n@app.get("/items/{item_id}")\ndef read_item(item_id):\n    return item_id\n@app.route("/health", methods=["GET", "POST"])\ndef health():\n    return "ok"\nclass Greeter:\n    def greet(self, name):\n        return helper(name)\n\ndef run():\n    return Greeter().greet("x")\n');
    const proc = spawn(process.execPath, [entry], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    const pending = new Map();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg.result ?? msg.error);
        }
      }
    });
    try {
      const init = await rpc(proc, pending, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: 2, client: { name: 'test', version: '0' }, workspace: { root, workspaceId: 'baseline' } },
      });
      assert.equal(init.protocolVersion, 2);
      const analyzed = await rpc(proc, pending, {
        jsonrpc: '2.0', id: 2, method: 'analyze',
        params: {
          workspaceId: 'baseline', root, mode: 'syntax',
          files: [{ path: 'sample.py', contentHash: 'h1' }],
          workspaceFiles: [{ path: 'sample.py', contentHash: 'h1' }],
          workspaceSetHash: 's',
        },
      });
      const file = analyzed.files[0];
      assert.equal(file.file, 'sample.py');
      assert.equal(file.analysisLevel, 'syntax');
      assert.ok(file.symbols.some((s) => s.name === 'Greeter' && s.kind === 'class'));
      assert.ok(file.symbols.some((s) => s.name === 'greet' && s.kind === 'method'));
      assert.ok(file.symbols.some((s) => s.name === 'run' && s.kind === 'function'));
      assert.ok(file.edges.some((e) => e.relation === 'imports' && e.to.ref === '.util'));
      assert.ok(file.edges.every((e) => e.relation !== 'calls' || e.resolution === 'unresolved'));
      const route = file.edges.find((e) => e.relation === 'registers');
      assert.equal(route?.resolution, 'resolved');
      assert.deepEqual(route?.metadata?.route, { framework: 'fastapi', method: 'GET', path: '/items/{item_id}' });
      assert.equal(route?.evidence?.line, 5);
      assert.equal(route?.to?.symbolKey, file.symbols.find((s) => s.name === 'read_item')?.key);
      const flaskRoutes = file.edges.filter((e) => e.relation === 'registers' && e.metadata?.route?.framework === 'flask');
      assert.deepEqual(
        flaskRoutes.map((e) => `${e.metadata.route.method} ${e.metadata.route.path}`).sort(),
        ['GET /health', 'POST /health'],
      );
      assert.ok(flaskRoutes.every((e) => e.resolution === 'resolved'));
    } finally {
      const exited = proc.exitCode === null ? once(proc, 'exit') : Promise.resolve();
      proc.kill();
      await exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
