import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BaselineEnvProbe, BaselineEnvTool } from '@weavecode/core';

const execFileAsync = promisify(execFile);

async function probeTool(name: string): Promise<BaselineEnvTool> {
  try {
    const args = ['--version'];
    const command = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : name;
    const commandArgs =
      process.platform === 'win32' ? ['/d', '/s', '/c', `${name} --version`] : args;
    const result = (await execFileAsync(command, commandArgs, {
      timeout: 2_000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    })) as unknown;
    const stdout =
      typeof result === 'string'
        ? result
        : ((result as { stdout?: string }).stdout ?? '');
    const version = stdout.split(/\r?\n/)[0]?.trim() || null;
    return { name, available: true, version };
  } catch {
    return { name, available: false, version: null };
  }
}

export async function probeEnvironment(): Promise<BaselineEnvProbe> {
  const tools = await Promise.all(['git', 'npm', 'pnpm'].map((name) => probeTool(name)));
  return {
    node: { version: process.version, platform: process.platform, arch: process.arch },
    tools,
  };
}
