import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { resolveWindowsCommand } from '../../runtime/windows-bin-resolver.js';

/** Which terminal "open in terminal" launches. `auto` probes per platform.
 *  `web` = 浏览器内 Web 终端（会话起在 Runtime Host，dashboard 右栏同区切换）；
 *  真要开一个系统终端窗口（项目目录 / 投递兜底 resume）时按平台自动候选。 */
export type TerminalPreset =
  | 'web'
  | 'auto'
  // Windows
  | 'wt' // Windows Terminal
  | 'powershell'
  | 'cmd'
  // macOS
  | 'terminal' // Terminal.app
  | 'iterm' // iTerm2
  // Linux
  | 'gnome' // gnome-terminal
  | 'konsole'
  // Windows / macOS / Linux
  | 'wezterm'
  // macOS / Linux only — Ghostty has no Windows build
  | 'ghostty'
  // Arbitrary command template
  | 'custom';

export interface TerminalSettings {
  preset: TerminalPreset;
  /** Template for `custom`; `{path}` is replaced with the quoted directory. */
  customCommand: string;
  /** Web 终端（preset=web）打开的 shell 命令行（可带参数，支持引号）；
   *  空 = 平台默认（win32 = `powershell.exe -NoLogo`，其余 = `$SHELL` / bash）。 */
  webShell?: string;
}

export const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  preset: 'web',
  customCommand: '',
  webShell: '',
};

/** 设置页的 Web 终端壳候选：本机真装了的常见 shell。 */
export interface WebShellChoice {
  /** 绝对路径（直接交给 Runtime Host spawn，路径上的裸名解析由它负责也可以）。 */
  command: string;
  label: string;
}

const WINDOWS_SHELL_CANDIDATES: ReadonlyArray<{ bin: string; label: string }> = [
  { bin: 'pwsh.exe', label: 'PowerShell 7' },
  { bin: 'powershell.exe', label: 'Windows PowerShell' },
  { bin: 'cmd.exe', label: 'cmd.exe' },
  { bin: 'wsl.exe', label: 'WSL' },
  { bin: 'bash.exe', label: 'bash (Git Bash / WSL)' },
];

/** win32：PATH 上找得到才列（`where` 解析链复用 runtime 那份，不另写一套）。 */
function windowsShellChoices(): WebShellChoice[] {
  return WINDOWS_SHELL_CANDIDATES.flatMap(({ bin, label }) => {
    const resolved = resolveWindowsCommand(bin, []);
    return resolved.kind === 'direct' ? [{ command: resolved.command, label }] : [];
  });
}

/** POSIX：/etc/shells 是本机合法登录 shell 的权威清单；没有该文件的发行版按常见路径兜底。 */
function posixShellChoices(): WebShellChoice[] {
  const listed = new Set<string>();
  try {
    for (const line of readFileSync('/etc/shells', 'utf8').split(/\r?\n/)) {
      const p = line.trim();
      if (p && !p.startsWith('#')) listed.add(p);
    }
  } catch {
    // 无 /etc/shells：走兜底清单
  }
  const envShell = process.env['SHELL'];
  if (envShell) listed.add(envShell);
  if (listed.size === 0) for (const p of ['/bin/sh', '/bin/bash', '/bin/zsh']) listed.add(p);
  return [...listed]
    .filter((p) => !/(^|\/)(nologin|false)$/.test(p) && existsSync(p))
    .map((p) => ({ command: p, label: basename(p) }));
}

let webShellChoicesCache: { platform: NodeJS.Platform; choices: WebShellChoice[] } | null = null;

/** 设置页候选（进程内缓存：机器的 shell 集合不随请求变）。 */
export function webShellChoices(platform: NodeJS.Platform = process.platform): WebShellChoice[] {
  if (webShellChoicesCache?.platform !== platform) {
    webShellChoicesCache = {
      platform,
      choices: platform === 'win32' ? windowsShellChoices() : posixShellChoices(),
    };
  }
  return webShellChoicesCache.choices;
}

/** 平台默认壳：win32 = Windows PowerShell；其余 = 登录 shell（daemon 环境常无 SHELL，回落 bash）。 */
export function defaultWebShell(platform: NodeJS.Platform = process.platform): {
  command: string;
  args: string[];
} {
  return platform === 'win32'
    ? { command: 'powershell.exe', args: ['-NoLogo'] }
    : { command: process.env['SHELL'] || 'bash', args: [] };
}

/** 命令行切分：引号感知（`"…"` / `'…'` 成组），空白分段；不走 shell 解释。 */
function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        out.push(cur);
        cur = '';
        started = false;
      }
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** Web 终端壳的 spawn 形：配置空 = 平台默认，否则按命令行解析出 command + args。 */
export function resolveWebShell(
  webShell: string | undefined,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  const tokens = splitCommandLine(webShell ?? '');
  if (tokens.length === 0) return defaultWebShell(platform);
  return { command: tokens[0]!, args: tokens.slice(1) };
}

export const ALL_TERMINAL_PRESETS: TerminalPreset[] = [
  'web',
  'auto',
  'wt',
  'powershell',
  'cmd',
  'terminal',
  'iterm',
  'gnome',
  'konsole',
  'wezterm',
  'ghostty',
  'custom',
];

/** Dropdown entry for the settings modal; only the current platform's
 * presets are offered, so `terminal`/`iterm` never appear on Windows. */
export interface TerminalPresetMeta {
  id: TerminalPreset;
  label: string;
}

const PRESET_LABELS: Record<TerminalPreset, string> = {
  web: 'Web 终端（浏览器内）',
  auto: '自动（探测可用终端）',
  wt: 'Windows Terminal',
  powershell: 'PowerShell',
  cmd: '命令提示符 (cmd)',
  terminal: 'Terminal.app',
  iterm: 'iTerm2',
  gnome: 'gnome-terminal',
  konsole: 'Konsole',
  wezterm: 'WezTerm',
  ghostty: 'Ghostty',
  custom: '自定义命令',
};

/** Presets selectable on the given platform (ordered for the dropdown).
 *
 * The list is a superset of what is installed — a preset is offered whenever
 * the terminal *can* run on that platform, since the machine running the
 * dashboard is not necessarily the one the choice is for. Ghostty is macOS and
 * Linux only (no official Windows build), so it is omitted on win32. */
export function terminalPresetsFor(platform: NodeJS.Platform): TerminalPresetMeta[] {
  const ids: TerminalPreset[] =
    platform === 'win32'
      ? ['web', 'auto', 'wt', 'wezterm', 'powershell', 'cmd', 'custom']
      : platform === 'darwin'
        ? ['web', 'auto', 'terminal', 'iterm', 'wezterm', 'ghostty', 'custom']
        : ['web', 'auto', 'gnome', 'konsole', 'wezterm', 'ghostty', 'custom'];
  return ids.map((id) => ({ id, label: PRESET_LABELS[id] }));
}

/** 终端开窗行为：落子后把目标 OS 窗口拉回可见（隐藏窗的自动恢复；默认开——
 *  项目 hideWindow 开着时该项目例外，open 路由先藏后开不冲突）。 */
export interface TerminalFocusSettings {
  focusOnOpen: boolean;
}

export const DEFAULT_TERMINAL_FOCUS_SETTINGS: TerminalFocusSettings = {
  focusOnOpen: true,
};

/** terminalFocus 段归一：布尔矫正，坏值落默认（开）。 */
export function normalizeTerminalFocus(raw: unknown): TerminalFocusSettings {
  const obj = (raw ?? {}) as Partial<TerminalFocusSettings>;
  return {
    focusOnOpen:
      typeof obj.focusOnOpen === 'boolean'
        ? obj.focusOnOpen
        : DEFAULT_TERMINAL_FOCUS_SETTINGS.focusOnOpen,
  };
}
