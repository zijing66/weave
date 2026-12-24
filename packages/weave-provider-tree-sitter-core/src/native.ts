import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderFileResult } from '@weavecode/weave-provider-sdk';

export interface NativeKernelSpec {
  id: string;
  grammarVersion?: string;
}

export interface NativeFileInput {
  path: string;
  contentHash: string;
}

interface NativePending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface NativeResponse {
  id?: number;
  result?: { files?: ProviderFileResult[] };
  error?: { code?: string; message?: string };
}

const exeName = process.platform === 'win32' ? 'weave-wai-native.exe' : 'weave-wai-native';

export function nativeKernelBinaryPath(): string | null {
  if (process.env.WEAVE_WAI_NATIVE_DISABLED === '1') return null;
  const explicit = process.env.WEAVE_WAI_NATIVE_BIN;
  if (explicit && existsSync(explicit)) return explicit;
  const platform = `${process.platform}-${process.arch}`;
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    const pkgJson = require.resolve(`@weavecode/weave-provider-tree-sitter-native-${platform}/package.json`);
    candidates.push(path.join(path.dirname(pkgJson), 'bin', exeName));
  } catch {
    /* optional platform package is absent */
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.resolve(here, '..', '..', `weave-provider-tree-sitter-native-${platform}`, 'bin', exeName));
  candidates.push(path.resolve(here, '..', '..', 'wai-tree-sitter-native', 'target', 'release', exeName));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export class NativeKernelClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, NativePending>();
  private disabled = false;

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: NativeResponse;
      try {
        message = JSON.parse(line) as NativeResponse;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      pending.resolve(message);
    }
  }

  private ensureChild(): ChildProcessWithoutNullStreams | null {
    if (this.disabled) return null;
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    const binary = nativeKernelBinaryPath();
    if (!binary) {
      this.disabled = true;
      return null;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      this.disabled = true;
      return null;
    }
    this.child = child;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.resume();
    child.on('error', () => {
      this.disabled = true;
      this.failAll(new Error('native-kernel-error'));
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      this.disabled = true;
      this.failAll(new Error('native-kernel-exited'));
    });
    return child;
  }

  private request(payload: Record<string, unknown>, timeoutMs: number): Promise<NativeResponse> {
    const child = this.ensureChild();
    if (!child) return Promise.reject(new Error('native-kernel-unavailable'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.disabled = true;
        child.kill();
        reject(new Error('native-kernel-timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => resolve(value as NativeResponse),
        reject,
        timer,
      });
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.disabled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async analyze(
    spec: NativeKernelSpec,
    input: { workspaceId?: string; root: string; files: NativeFileInput[]; maxFileBytes: number },
  ): Promise<ProviderFileResult[] | null> {
    try {
      const timeoutMs = Math.min(120_000, Math.max(30_000, input.files.length * 2_000));
      const response = await this.request(
        {
          method: 'analyze',
          workspaceId: input.workspaceId ?? 'baseline',
          root: input.root,
          specId: spec.id,
          ...(spec.grammarVersion ? { grammarVersion: spec.grammarVersion } : {}),
          maxFileBytes: input.maxFileBytes,
          files: input.files,
        },
        timeoutMs,
      );
      if (response.error) return null;
      const files = response.result?.files;
      return Array.isArray(files) ? files : null;
    } catch {
      return null;
    }
  }
}

let sharedClient: NativeKernelClient | null = null;

export function analyzeWithNative(
  spec: NativeKernelSpec,
  input: { workspaceId?: string; root: string; files: NativeFileInput[]; maxFileBytes: number },
): Promise<ProviderFileResult[] | null> {
  if (!sharedClient) sharedClient = new NativeKernelClient();
  return sharedClient.analyze(spec, input);
}
