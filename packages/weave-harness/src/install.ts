import type { Harness } from '@weavecode/core';

/**
 * 各 harness 的官方安装命令（init 检测到未装时给用户确认后代跑）。安装知识归
 * harness 包——weave 不捆绑宿主二进制，只代跑官方渠道；探测用 bin 复用
 * `HARNESS_DRIVERS[h].resume.bin`，不在此重复。`shell` = 安装通道是否依赖 npm
 * （false = 独立脚本通道，provision 跳过 npm 前置闸）；`website` = 官网链接
 * （配置页安装步直显，web 零 harness 分支）。`latestVersion` / `plan` 供配置页
 * 安装步的升级检测与一键安装，键形与渠道仍全归 harness。
 */
export interface HarnessInstallSpec {
  command: string;
  shell: boolean;
  website: string;
  latestVersion(): Promise<string | null>;
  plan(input: { installed: boolean; bin: string | null }): { command: string; args: string[]; shell: boolean };
}

const NPM_LATEST_TIMEOUT_MS = 8000;
const AGY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';

async function npmLatest(pkg: string): Promise<string | null> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
      signal: AbortSignal.timeout(NPM_LATEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === 'string' && body.version ? body.version : null;
  } catch {
    return null;
  }
}

function agyPlatform(): string {
  if (process.platform === 'win32') return process.arch === 'arm64' ? 'windows_arm64' : 'windows_amd64';
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'darwin_arm64' : 'darwin_amd64';
  return process.arch === 'arm64' ? 'linux_arm64' : 'linux_amd64';
}

async function agyLatest(): Promise<string | null> {
  try {
    const res = await fetch(`${AGY_MANIFEST_BASE}/manifests/${agyPlatform()}.json`, {
      signal: AbortSignal.timeout(NPM_LATEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === 'string' && body.version ? body.version : null;
  } catch {
    return null;
  }
}

function npmPlan(pkg: string): HarnessInstallSpec['plan'] {
  return () => ({ command: `npm install -g ${pkg}@latest`, args: [], shell: true });
}

export const HARNESS_INSTALL: Record<Harness, HarnessInstallSpec> = {
  claude: {
    command: 'npm install -g @anthropic-ai/claude-code',
    shell: true,
    website: 'https://claude.com/product/claude-code',
    latestVersion: () => npmLatest('@anthropic-ai/claude-code'),
    plan: npmPlan('@anthropic-ai/claude-code'),
  },
  codex: {
    command: 'npm install -g @openai/codex',
    shell: true,
    website: 'https://developers.openai.com/codex',
    latestVersion: () => npmLatest('@openai/codex'),
    plan: npmPlan('@openai/codex'),
  },
  // agy 官方分发 = 平台安装脚本（win = install.ps1，装到 %LOCALAPPDATA%\agy\bin
  // 并由 `agy install` 接管 PATH；npm 上的 antigravity-cli 是占位假包，别用）。
  // 已装时安装脚本会直接跳过（提示已装），升级走 `agy update`。
  antigravity: {
    command: 'irm https://antigravity.google/cli/install.ps1 | iex',
    shell: false,
    website: 'https://antigravity.google',
    latestVersion: agyLatest,
    plan({ installed, bin }) {
      if (installed) {
        if (bin) return { command: bin, args: ['update'], shell: false };
        return { command: 'agy update', args: [], shell: true };
      }
      if (process.platform === 'win32') {
        return {
          command: 'powershell.exe',
          args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://antigravity.google/cli/install.ps1 | iex'],
          shell: false,
        };
      }
      return { command: 'sh', args: ['-c', 'curl -fsSL https://antigravity.google/cli/install.sh | sh'], shell: false };
    },
  },
};
