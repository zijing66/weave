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

test('typescript pilot provider extracts TS and TSX symbols with unresolved calls', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-ts-ts-'));
  try {
    writeFileSync(
      path.join(root, 'sample.ts'),
      "import { helper } from './util';\nexport interface Shape { area(): number }\nexport class Box implements Shape {\n  area(): number { return helper(1); }\n}\nexport function run(): number { return new Box().area(); }\n",
    );
    writeFileSync(path.join(root, 'view.tsx'), 'export function View() { const el = build(); return <div>{el}</div>; }\n');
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
      assert.equal(init.protocolVersion, 1);
      const analyzed = await rpc(proc, pending, {
        jsonrpc: '2.0', id: 2, method: 'analyze',
        params: {
          workspaceId: 'baseline', root, mode: 'syntax',
          files: [
            { path: 'sample.ts', contentHash: 'h1' },
            { path: 'view.tsx', contentHash: 'h2' },
          ],
          workspaceFiles: [
            { path: 'sample.ts', contentHash: 'h1' },
            { path: 'view.tsx', contentHash: 'h2' },
          ],
          workspaceSetHash: 's',
        },
      });
      const ts = analyzed.files.find((f) => f.file === 'sample.ts');
      assert.ok(ts.symbols.some((s) => s.name === 'Shape' && s.kind === 'interface'));
      assert.ok(ts.symbols.some((s) => s.name === 'Box' && s.kind === 'class'));
      assert.ok(ts.symbols.some((s) => s.name === 'area' && s.kind === 'method'));
      assert.ok(ts.symbols.some((s) => s.name === 'run' && s.kind === 'function'));
      assert.ok(ts.edges.some((e) => e.relation === 'imports' && e.to.ref === './util'));
      assert.ok(ts.edges.every((e) => e.relation !== 'calls' || e.resolution === 'unresolved'));
      const tsx = analyzed.files.find((f) => f.file === 'view.tsx');
      assert.ok(tsx.symbols.some((s) => s.name === 'View' && s.kind === 'function'));
    } finally {
      const exited = proc.exitCode === null ? once(proc, 'exit') : Promise.resolve();
      proc.kill();
      await exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
