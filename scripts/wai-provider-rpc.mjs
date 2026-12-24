import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export function loadProviderPackage(providerDir) {
  const dir = path.resolve(providerDir);
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const manifest = pkg.weave?.provider;
  if (!manifest || typeof manifest !== 'object') {
    throw new Error(`weave.provider manifest missing in ${dir}`);
  }
  if (manifest.transport !== 'wai-jsonrpc') {
    throw new Error(`provider transport ${manifest.transport} is not executable by wai-provider-rpc`);
  }
  if (typeof manifest.entry !== 'string' || !manifest.entry.startsWith('./') || manifest.entry.includes('..')) {
    throw new Error('manifest entry must be a ./ relative path without ..');
  }
  return { dir, pkg, manifest, entryPath: path.resolve(dir, manifest.entry) };
}

export class ProviderRpcClient {
  constructor({ dir, manifest, entryPath }) {
    this.provider = { dir, manifest, entryPath };
    this.proc = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
  }

  async start(workspaceRoot) {
    const args = [];
    for (const arg of this.provider.manifest.runtime?.nodeArgs ?? []) {
      if (arg === '--liftoff-only' || /^--max-old-space-size=\d+$/.test(arg)) args.push(arg);
    }
    args.push(this.provider.entryPath);
    this.proc = spawn(process.execPath, args, {
      cwd: workspaceRoot,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.onData(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8192);
    });
    this.proc.on('exit', (code) => {
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(new Error(`provider-exited:${code ?? 'signal'}`));
      }
    });
    const init = await this.request('initialize', {
      protocolVersion: 2,
      client: { name: 'wai-tool', version: '1' },
      workspace: { root: workspaceRoot, workspaceId: 'baseline' },
    });
    if (Number(init?.protocolVersion) !== 2) throw new Error('unsupported protocolVersion');
    return init;
  }

  async openWorkspace(params, timeoutMs = 30_000) {
    return this.request('workspace/open', params, timeoutMs);
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.id !== 'number') continue;
      const pending = this.pending.get(msg.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(`rpc-error:${msg.error.code ?? ''}:${msg.error.message ?? ''}`));
      else pending.resolve(msg.result);
    }
  }

  request(method, params, timeoutMs = 60_000) {
    if (!this.proc) return Promise.reject(new Error('provider-not-started'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        try {
          this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })}\n`);
        } catch {
          /* ignore */
        }
        reject(new Error(`timeout:${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async analyze(params, timeoutMs = 60_000) {
    return this.request('analyze', params, timeoutMs);
  }

  async stop() {
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    try {
      await this.request('shutdown', {}, 1_500);
    } catch {
      /* best-effort */
    }
    try {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'exit', params: {} })}\n`);
    } catch {
      /* already closed */
    }
    const exited = proc.exitCode === null ? once(proc, 'exit') : Promise.resolve();
    const timer = setTimeout(() => {
      if (proc.exitCode === null) proc.kill();
    }, 1_000);
    timer.unref?.();
    await exited.catch(() => undefined);
    clearTimeout(timer);
  }
}
