import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'dist/provider.js');

function rpc(proc, pending, message) {
  return new Promise((resolve, reject) => {
    const id = message.id;
    pending.set(id, resolve);
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${id}`));
      }
    }, 10000).unref();
  });
}

test('go syntax provider extracts symbols, imports and unresolved calls', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-ts-go-'));
  try {
    writeFileSync(
      path.join(root, 'main.go'),
      'package main\n\nimport (\n\t"fmt"\n\t"./util"\n\t"github.com/gin-gonic/gin"\n)\n\ntype Greeter struct {\n\tName string\n}\n\nfunc (g *Greeter) Greet() string {\n\treturn util.Helper(fmt.Sprint(g.Name))\n}\n\nfunc ListUsers(c *gin.Context) {}\n\nfunc Register(r *gin.Engine) {\n\tg := r.Group("/api")\n\tg.GET("/users", ListUsers)\n}\n\nfunc Run() string {\n\treturn (&Greeter{Name: "x"}).Greet()\n}\n',
    );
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
          files: [{ path: 'main.go', contentHash: 'h1' }],
          workspaceFiles: [{ path: 'main.go', contentHash: 'h1' }],
          workspaceSetHash: 's',
        },
      });
      const file = analyzed.files[0];
      assert.equal(file.file, 'main.go');
      assert.equal(file.analysisLevel, 'syntax');
      assert.ok(file.symbols.some((s) => s.name === 'Greeter' && s.kind === 'type'));
      assert.ok(file.symbols.some((s) => s.name === 'Greet' && s.kind === 'method'));
      assert.ok(file.symbols.some((s) => s.name === 'Run' && s.kind === 'function' && s.exported === true));
      assert.ok(file.edges.some((e) => e.relation === 'imports' && e.to.ref === 'fmt'));
      assert.ok(file.edges.some((e) => e.relation === 'imports' && e.to.ref === './util'));
      assert.ok(file.edges.every((e) => e.relation !== 'calls' || e.resolution === 'unresolved'));
      const route = file.edges.find((e) => e.relation === 'registers');
      assert.equal(route?.resolution, 'resolved');
      assert.deepEqual(route?.metadata?.route, { framework: 'gin', method: 'GET', path: '/api/users' });
      assert.equal(route?.evidence?.line, 21);
      assert.equal(route?.to?.symbolKey, file.symbols.find((s) => s.name === 'ListUsers')?.key);
    } finally {
      const exited = proc.exitCode === null ? once(proc, 'exit') : Promise.resolve();
      proc.kill();
      await exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
