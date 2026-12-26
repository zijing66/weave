import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'dist/provider.js');
function rpc(proc, pending, message) { return new Promise((resolve, reject) => { const id = message.id; pending.set(id, resolve); proc.stdin.write(JSON.stringify(message) + '\n'); setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout')); } }, 10000).unref(); }); }
test('objc syntax provider extracts symbols and imports', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-ts-objc-'));
  try {
    writeFileSync(path.join(root, 'sample.m'), "#import <Foundation/Foundation.h>\n@interface Greeter : NSObject\n- (NSString *)greet:(NSString *)name;\n@end\n@implementation Greeter\n- (NSString *)greet:(NSString *)name { return helper(name); }\n@end\nstatic int run(void) { return 1; }\n");
    const proc = spawn(process.execPath, [entry], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = ''; const pending = new Map(); proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { buffer += chunk; let idx; while ((idx = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, idx).trim(); buffer = buffer.slice(idx + 1); if (!line) continue; const msg = JSON.parse(line); if (typeof msg.id === 'number' && pending.has(msg.id)) { const resolve = pending.get(msg.id); pending.delete(msg.id); resolve(msg.result ?? msg.error); } } });
    try {
      const init = await rpc(proc, pending, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2, client: { name: 'test', version: '0' }, workspace: { root, workspaceId: 'baseline' } } });
      assert.equal(init.protocolVersion, 2);
      const analyzed = await rpc(proc, pending, { jsonrpc: '2.0', id: 2, method: 'analyze', params: { workspaceId: 'baseline', root, mode: 'syntax', files: [{ path: 'sample.m', contentHash: 'h1' }], workspaceFiles: [{ path: 'sample.m', contentHash: 'h1' }], workspaceSetHash: 's' } });
      const file = analyzed.files[0];
      assert.ok(['ok','partial'].includes(file.status), JSON.stringify(file));
      for (const [name, kind] of [["Greeter","class"],["greet","method"],["run","function"]]) assert.ok(file.symbols.some((s) => s.name === name && s.kind === kind), 'missing ' + name + '/' + kind + ' in ' + JSON.stringify(file.symbols.map((s) => [s.name, s.kind])));
      assert.ok(file.edges.some((e) => e.relation === 'imports' && String(e.to.ref).includes("Foundation/Foundation.h")), 'missing import in ' + JSON.stringify(file.edges.map((e) => [e.relation, e.to.ref])));
      assert.ok(file.edges.every((e) => e.relation !== 'calls' || e.resolution === 'unresolved'));
    } finally { const exited = proc.exitCode === null ? once(proc, 'exit') : Promise.resolve(); proc.kill(); await exited; }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
