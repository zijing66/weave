import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { openDatabase } from '../db/db.js';
import { getDbPath } from '../db/paths.js';
import { resolveWindowsCommand } from '../runtime/windows-bin-resolver.js';
import { DEFAULT_BIND_HOST } from './port.js';

/**
 * Daemon-level settings (as opposed to per-project or harness settings):
 * machine-local preferences for the dashboard itself.
 *
 * Stored in the daemon database — a generic `settings` key-value table
 * (config unified into the DB; no config files are written or read).
 * Values are text; reads run mergeDefaults so missing/corrupt entries
 * heal to the defaults. Keys are declared in KEYS and written as a full set.
 */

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

/**
 * UI/CLI language. Machine-level and stored in the daemon settings table so
 * the dashboard and the `weave` CLI read the same value.
 *
 * Extending: add the tag here and to SUPPORTED_LOCALES, then provide the
 * matching web/CLI dictionaries — both are `Record<Locale, …>`, so a new
 * locale without dictionaries fails to compile (by design).
 */
export type Locale = 'zh-CN' | 'en';

/** Registration point for future locales (ja, ko, …). */
export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en'];

export const DEFAULT_LOCALE: Locale = 'zh-CN';

export interface DaemonSettings {
  terminal: TerminalSettings;
  locale: Locale;
  /** D3 hooks 系统总开关（规则级 enabled 另控；关掉后 dispatcher 全量短路）。 */
  hooks: HooksSettings;
  /** 事件日志（hook_events）保留策略——缺省走默认值（读时归一化）。 */
  events?: EventsSettings;
  /** 会话闲置移除策略（无操作 n 天后自动移除）——缺省走默认值（读时归一化）。 */
  sessions?: SessionsSettings;
  /** 会话扩展点（陈旧闸窗）——缺省走默认值（读时归一化）。 */
  extensions?: ExtensionsSettings;
  /** 开机自启动 daemon（系统级自启动项；缺省关闭——读时归一化）。 */
  startup?: StartupSettings;
  /** 监听面（绑定地址；缺省放开 0.0.0.0——读时归一化）。 */
  server?: ServerSettings;
  /** AI 助手（地址/模型；缺省空 = 未配置——读时归一化）。 */
  ai?: AiSettings;
  /** 决策模型（编排条件边判断；缺省空 = 未配置，判断回落 fork——读时归一化）。 */
  decision?: DecisionSettings;
  /** 对话导出 HTML 的自定义头（多份保存、一份在用——读时归一化）。 */
  htmlExport?: HtmlExportSettings;
  /** 桌面宠物窗（开关/选宠/提醒——读时归一化）。 */
  pet?: PetSettings;
  /** 联邦与 mTCP 发现（默认关——安全红线：pairing 显式授权，读时归一化）。 */
  federation?: FederationSettings;
  /** 每日自动备份（默认开、凌晨 1 点——读时归一化）。 */
  backup?: BackupSettings;
  /** 终端开窗行为（落子后拉回可见——读时归一化）。 */
  terminalFocus?: TerminalFocusSettings;
  /** 实时预览画质与传输（读时归一化）。 */
  preview?: PreviewSettings;
  /** 进程注入口（按规则给子进程补参数/环境变量——读时归一化）。 */
  processInject?: ProcessInjectSettings;
}

export interface HooksSettings {
  enabled: boolean;
}

/** hook_events 被动清理保留天数（跨天首条写入时删除更早日志）。 */
export interface EventsSettings {
  retentionDays: number;
}

/** 会话闲置移除保留天数（= lastSeenAt 起算的无操作窗，到期自动移除会话行）+
 *  列表收纳天数（超过 n 天没活动的旧会话折叠进列表底部「已收纳」区）。 */
export interface SessionsSettings {
  idleDays: number;
  archiveDays: number;
  /** daemon 重启后自动拉起（仅 Runtime Host 形态的会话；缺省开）。 */
  autoRevive?: AutoReviveSettings;
}

/** 自动拉起的触发理由（用户裁决 2026-12-12：主动中断默认不拉——aborted 是
 *  想要「中断的也续上」时才开的子项）。 */
export type AutoReviveReason = 'abnormalEnd' | 'crons' | 'aborted';

export interface AutoReviveSettings {
  enabled: boolean;
  /** 触发理由白名单。 */
  reasons: AutoReviveReason[];
}

export const DEFAULT_AUTO_REVIVE_SETTINGS: AutoReviveSettings = {
  enabled: true,
  reasons: ['abnormalEnd', 'crons'],
};

/** 会话扩展点：陈旧闸窗（毫秒；回放中超龄事件记 skipped:stale 不执行）。 */
export interface ExtensionsSettings {
  staleMs: number;
}

/** daemon 是否随系统登录自启（默认关）。 */
export interface StartupSettings {
  launchOnLogin: boolean;
}

/** 监听面设置：只有绑定地址（默认放开 0.0.0.0，由 dashboard 密码认证兜底；
 *  可改回 127.0.0.1）。协议恒 HTTPS、端口恒 daemon 主端口（2026-11-23 裁决：
 *  HTTP 下线，不再有第二个 TLS 监听）。 */
export interface ServerSettings {
  bindHost: string;
}

/** 终端开窗行为：落子后把目标 OS 窗口拉回可见（隐藏窗的自动恢复；默认开——
 *  项目 hideWindow 开着时该项目例外，open 路由先藏后开不冲突）。 */
export interface TerminalFocusSettings {
  focusOnOpen: boolean;
}

export const DEFAULT_TERMINAL_FOCUS_SETTINGS: TerminalFocusSettings = {
  focusOnOpen: true,
};

/** 实时预览的画质档（浏览器源与桌面源分开）；宽度封顶 1920，帧率/质量有界。 */
export interface PreviewSettings {
  browser: { maxWidth: number; quality: number; fps: number; transport: 'webrtc' | 'jpeg' };
  desktop: { maxWidth: number; quality: number; fps: number };
}

export const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = {
  browser: { maxWidth: 1280, quality: 60, fps: 30, transport: 'webrtc' },
  desktop: { maxWidth: 1280, quality: 60, fps: 15 },
};

export interface ProcessInjectMatch {
  /** 正则，匹配可执行文件名（basename，忽略大小写）。 */
  command?: string;
  /** 每个正则都必须命中至少一个参数。 */
  argsAll?: string[];
  /** 任一正则命中任一参数则不注入。 */
  argsNone?: string[];
  /** 环境变量精确匹配。 */
  env?: Record<string, string>;
}

export interface ProcessInjectAction {
  /** 追加参数（幂等：同 flag 已存在则跳过）。 */
  args?: string[];
  /** 设置/覆盖环境变量。 */
  env?: Record<string, string>;
}

export interface ProcessInjectRule {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  builtin?: boolean;
  match: ProcessInjectMatch;
  inject: ProcessInjectAction;
}

export interface ProcessInjectSettings {
  enabled: boolean;
  rules: ProcessInjectRule[];
}

export const DEFAULT_PROCESS_INJECT_RULES: ProcessInjectRule[] = [
  {
    id: 'builtin-cdp-chromium',
    name: 'Chromium / Playwright CDP',
    description:
      '为带 --remote-debugging-pipe 的 Chromium 进程补开 CDP 端口，使实时画面可发现；已有端口参数不重复注入',
    enabled: true,
    builtin: true,
    match: {
      command: '(chrome|msedge|chromium|chrome-headless-shell)',
      argsAll: ['--remote-debugging-pipe'],
      argsNone: ['--remote-debugging-port'],
    },
    inject: { args: ['--remote-debugging-port=0'] },
  },
];

export const DEFAULT_PROCESS_INJECT_SETTINGS: ProcessInjectSettings = {
  enabled: true,
  rules: DEFAULT_PROCESS_INJECT_RULES,
};

/**
 * AI 助手（OpenAI 兼容端点）的非密配置。**api key 不在这里**——它落
 * `<dataDir>/ai.json`（0600，见 daemon/ai-config.ts），本表是 UI 可读面。
 */
export interface AiSettings {
  baseUrl: string;
  model: string;
}

/**
 * 决策模型（Jev 兼容 / System One 接口）的非密配置。**api key 不在这里**——
 * 它落 `<dataDir>/decision.json`（0600，见 daemon/decision-config.ts）。
 */
export interface DecisionSettings {
  baseUrl: string;
  model: string;
}

/** 一份「自定义头」：导出 HTML 时里原样注入 `</head>` 之前（内联 style/script/片段）。 */
export interface HtmlExportProfile {
  id: string;
  name: string;
  head: string;
}

/** 对话导出 HTML 的头配置：多份保存、一份在用（activeId 为空 = 不带自定义头）。 */
export interface HtmlExportSettings {
  activeId: string | null;
  profiles: HtmlExportProfile[];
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

export const DEFAULT_HOOKS_SETTINGS: HooksSettings = { enabled: true };

/** 保留 90 天：与总览「大于30天」档兼容，留足回溯窗口。 */
export const DEFAULT_EVENT_RETENTION_DAYS = 90;

export const DEFAULT_EVENTS_SETTINGS: EventsSettings = {
  retentionDays: DEFAULT_EVENT_RETENTION_DAYS,
};

/** 闲置 90 天移除：与事件日志同界（会话行连同其事件一起走），总览「大于30天」
 *  档仍留有 30-90 天窗口可看；新会话随首个事件即建档，不会被快清误伤。 */
export const DEFAULT_SESSION_IDLE_DAYS = 90;

/** 列表收纳阈值（默认 5 天前的会话收进「已收纳」区；展示层策略，不影响任何服务端行为）。 */
export const DEFAULT_SESSION_ARCHIVE_DAYS = 5;

export const DEFAULT_SESSIONS_SETTINGS: SessionsSettings = {
  idleDays: DEFAULT_SESSION_IDLE_DAYS,
  archiveDays: DEFAULT_SESSION_ARCHIVE_DAYS,
  autoRevive: DEFAULT_AUTO_REVIVE_SETTINGS,
};

export const DEFAULT_EXTENSION_STALE_MS = 10 * 60_000;

export const DEFAULT_EXTENSIONS_SETTINGS: ExtensionsSettings = { staleMs: DEFAULT_EXTENSION_STALE_MS };

export const DEFAULT_STARTUP_SETTINGS: StartupSettings = { launchOnLogin: false };

/** 默认放开绑定（局域网可达）：dashboard 密码认证是这层的兜底。HTTPS 与 HTTP 并存（见 daemon/tls.ts）。 */
export const DEFAULT_SERVER_SETTINGS: ServerSettings = { bindHost: DEFAULT_BIND_HOST };

/** 缺省未配置（地址/模型皆空）——助手按钮此时不显示。 */
export const DEFAULT_AI_SETTINGS: AiSettings = { baseUrl: '', model: '' };

/** 缺省未配置——条件边判断此时回落 fork 子 Agent。 */
export const DEFAULT_DECISION_SETTINGS: DecisionSettings = { baseUrl: '', model: '' };

/** 缺省没有头配置（导出不带自定义头）。 */
export const DEFAULT_HTML_EXPORT_SETTINGS: HtmlExportSettings = { activeId: null, profiles: [] };

/** 桌面宠物窗：默认关、默认内置蜘蛛、提醒开、默认小号、默认右下角。 */
export interface PetSettings {
  enabled: boolean;
  petId: string;
  notifications: boolean;
  /** 窗尺寸档（S=160×192 / M=200×240 / L=280×336）；右键菜单循环切换。 */
  size: 'small' | 'medium' | 'large';
  /** 窗屏幕坐标（拖拽后记档；缺省 = exe 落默认位——主屏右下角）。 */
  pos?: { x: number; y: number };
}

export const DEFAULT_PET_SETTINGS: PetSettings = {
  enabled: false,
  petId: 'weave-spider',
  notifications: true,
  size: 'small',
};

/**
 * 联邦与 mTCP 发现（E3）：discovery = 广播本机 MCP 端点到 LAN（只广播不接收执行）；
 * federation = 跨机联邦面总闸（默认关——pairing 显式授权、联邦默认关闭，D8 红线）。
 * per-peer token 不在这里（落 <local>/peer-tokens/，0600）。
 */
export interface FederationSettings {
  discovery: boolean;
  enabled: boolean;
  /** 邀请自动接受（F2，默认关——全程 HITL 裁决：接受必须手动点）。 */
  autoAccept?: boolean;
}

export const DEFAULT_FEDERATION_SETTINGS: FederationSettings = {
  discovery: false,
  enabled: false,
  autoAccept: false,
};

/**
 * 每日自动备份：配置面（DB 白名单表 + market 的 git 管理文件）默认全含；
 * 历史会话域（hook_events/sessions/uploads）可选。保留 7 天滚动。
 */
export interface BackupSettings {
  enabled: boolean;
  /** 每日触发时刻（小时，0-23；默认 1 点）。 */
  hour: number;
  /** 历史会话域随包（气泡 + 上传图同进同退；默认关——包会到 GB 级）。 */
  includeHistory: boolean;
  /** 备份包滚动保留天数（1-365；默认 7）。 */
  retentionDays: number;
}

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  enabled: true,
  hour: 1,
  includeHistory: false,
  retentionDays: 7,
};

/** 尺寸档 → 窗像素（宽×高；精灵单元比例约 12:13，留气泡余量）。 */
export const PET_SIZE_PRESETS: Record<PetSettings['size'], { width: number; height: number }> = {
  small: { width: 160, height: 192 },
  medium: { width: 200, height: 240 },
  large: { width: 280, height: 336 },
};

export const DEFAULT_DAEMON_SETTINGS: DaemonSettings = {
  terminal: DEFAULT_TERMINAL_SETTINGS,
  locale: DEFAULT_LOCALE,
  hooks: DEFAULT_HOOKS_SETTINGS,
  decision: DEFAULT_DECISION_SETTINGS,
  events: DEFAULT_EVENTS_SETTINGS,
  sessions: DEFAULT_SESSIONS_SETTINGS,
  extensions: DEFAULT_EXTENSIONS_SETTINGS,
  startup: DEFAULT_STARTUP_SETTINGS,
  server: DEFAULT_SERVER_SETTINGS,
  ai: DEFAULT_AI_SETTINGS,
  htmlExport: DEFAULT_HTML_EXPORT_SETTINGS,
  pet: DEFAULT_PET_SETTINGS,
  federation: DEFAULT_FEDERATION_SETTINGS,
  backup: DEFAULT_BACKUP_SETTINGS,
  terminalFocus: DEFAULT_TERMINAL_FOCUS_SETTINGS,
  preview: DEFAULT_PREVIEW_SETTINGS,
  processInject: DEFAULT_PROCESS_INJECT_SETTINGS,
};

/** Coerce a stored locale to a supported one (whitelist, never throws). */
export function resolveLocale(raw: unknown): Locale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(raw as string)
    ? (raw as Locale)
    : DEFAULT_LOCALE;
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

/** 头配置条数/单份 head 的上限（这是「用户填的一段 HTML」，不是无界存储）。 */
const HTML_EXPORT_MAX_PROFILES = 50;
const HTML_EXPORT_MAX_HEAD = 200_000;

/**
 * 头配置归一：只留三字段皆字符串的项、id 去重、名称空则给序号；`activeId` 认不回
 * 任何一项就归 null（导出不带自定义头）。**内容原样保留**——它只在导出文件里注入，
 * 从不进 dashboard 的渲染面。
 */
function normalizeHtmlExport(raw: unknown): HtmlExportSettings {
  const obj = (raw ?? {}) as Partial<HtmlExportSettings>;
  const seen = new Set<string>();
  const profiles: HtmlExportProfile[] = [];
  for (const item of Array.isArray(obj.profiles) ? obj.profiles : []) {
    const p = (item ?? {}) as Partial<HtmlExportProfile>;
    if (typeof p.id !== 'string' || p.id === '' || seen.has(p.id)) continue;
    if (typeof p.name !== 'string' || typeof p.head !== 'string') continue;
    seen.add(p.id);
    profiles.push({
      id: p.id,
      name: p.name.trim() || `profile-${profiles.length + 1}`,
      head: p.head.slice(0, HTML_EXPORT_MAX_HEAD),
    });
    if (profiles.length >= HTML_EXPORT_MAX_PROFILES) break;
  }
  const activeId =
    typeof obj.activeId === 'string' && seen.has(obj.activeId) ? obj.activeId : null;
  return { activeId, profiles };
}

/** 宠物窗归一：布尔/字符串矫正；petId 认不回合法形状就回落内置默认宠。 */
function normalizePet(raw: unknown): PetSettings {
  const obj = (raw ?? {}) as Partial<PetSettings>;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PET_SETTINGS.enabled,
    petId:
      typeof obj.petId === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/i.test(obj.petId)
        ? obj.petId
        : DEFAULT_PET_SETTINGS.petId,
    notifications:
      typeof obj.notifications === 'boolean'
        ? obj.notifications
        : DEFAULT_PET_SETTINGS.notifications,
    size:
      obj.size === 'small' || obj.size === 'medium' || obj.size === 'large'
        ? obj.size
        : DEFAULT_PET_SETTINGS.size,
    pos:
      obj.pos &&
      typeof obj.pos === 'object' &&
      typeof (obj.pos as { x?: unknown }).x === 'number' &&
      typeof (obj.pos as { y?: unknown }).y === 'number'
        ? { x: (obj.pos as { x: number }).x, y: (obj.pos as { y: number }).y }
        : undefined,
  };
}

function mergeDefaults(raw: unknown): DaemonSettings {
  const obj = (raw ?? {}) as Partial<DaemonSettings>;
  const term = (obj.terminal ?? {}) as Partial<TerminalSettings>;
  const hooks = (obj.hooks ?? {}) as Partial<HooksSettings>;
  const events = (obj.events ?? {}) as Partial<EventsSettings>;
  const sessions = (obj.sessions ?? {}) as Partial<SessionsSettings>;
  const extensions = (obj.extensions ?? {}) as Partial<ExtensionsSettings>;
  const startup = (obj.startup ?? {}) as Partial<StartupSettings>;
  const server = (obj.server ?? {}) as Partial<ServerSettings>;
  const ai = (obj.ai ?? {}) as Partial<AiSettings>;
  const decision = (obj.decision ?? {}) as Partial<DecisionSettings>;
  const htmlExport = normalizeHtmlExport(obj.htmlExport);
  const pet = normalizePet(obj.pet);
  const federationRaw = (obj.federation ?? {}) as Partial<FederationSettings>;
  const federation: FederationSettings = {
    discovery:
      typeof federationRaw.discovery === 'boolean'
        ? federationRaw.discovery
        : DEFAULT_FEDERATION_SETTINGS.discovery,
    enabled:
      typeof federationRaw.enabled === 'boolean'
        ? federationRaw.enabled
        : DEFAULT_FEDERATION_SETTINGS.enabled,
    autoAccept:
      typeof federationRaw.autoAccept === 'boolean'
        ? federationRaw.autoAccept
        : DEFAULT_FEDERATION_SETTINGS.autoAccept,
  };
  const retention =
    Number.isInteger(events.retentionDays) && (events.retentionDays as number) >= 1
      ? (events.retentionDays as number)
      : DEFAULT_EVENTS_SETTINGS.retentionDays;
  const idleDays =
    Number.isInteger(sessions.idleDays) && (sessions.idleDays as number) >= 1
      ? (sessions.idleDays as number)
      : DEFAULT_SESSIONS_SETTINGS.idleDays;
  const archiveDays =
    Number.isInteger(sessions.archiveDays) && (sessions.archiveDays as number) >= 0
      ? (sessions.archiveDays as number)
      : DEFAULT_SESSION_ARCHIVE_DAYS;
  const autoReviveRaw = (sessions.autoRevive ?? {}) as Partial<AutoReviveSettings>;
  const autoRevive: AutoReviveSettings = {
    enabled:
      typeof autoReviveRaw.enabled === 'boolean'
        ? autoReviveRaw.enabled
        : DEFAULT_AUTO_REVIVE_SETTINGS.enabled,
    reasons: Array.isArray(autoReviveRaw.reasons)
      ? autoReviveRaw.reasons.filter(
          (r): r is AutoReviveReason =>
            r === 'abnormalEnd' || r === 'crons' || r === 'aborted',
        )
      : DEFAULT_AUTO_REVIVE_SETTINGS.reasons,
  };
  return {
    terminal: {
      preset: ALL_TERMINAL_PRESETS.includes(term.preset as TerminalPreset)
        ? (term.preset as TerminalPreset)
        : DEFAULT_TERMINAL_SETTINGS.preset,
      customCommand: typeof term.customCommand === 'string' ? term.customCommand : '',
      webShell: typeof term.webShell === 'string' ? term.webShell : '',
    },
    locale: resolveLocale(obj.locale),
    hooks: {
      enabled: typeof hooks.enabled === 'boolean' ? hooks.enabled : DEFAULT_HOOKS_SETTINGS.enabled,
    },
    events: { retentionDays: retention },
    sessions: { idleDays, archiveDays, autoRevive },
    extensions: {
      staleMs:
        Number.isFinite(extensions.staleMs) && (extensions.staleMs as number) > 0
          ? (extensions.staleMs as number)
          : DEFAULT_EXTENSIONS_SETTINGS.staleMs,
    },
    startup: {
      launchOnLogin:
        typeof startup.launchOnLogin === 'boolean'
          ? startup.launchOnLogin
          : DEFAULT_STARTUP_SETTINGS.launchOnLogin,
    },
    server: {
      bindHost:
        typeof server.bindHost === 'string' && server.bindHost.trim() !== ''
          ? server.bindHost.trim()
          : DEFAULT_SERVER_SETTINGS.bindHost,
    },
    ai: {
      baseUrl: typeof ai.baseUrl === 'string' ? ai.baseUrl.trim() : '',
      model: typeof ai.model === 'string' ? ai.model.trim() : '',
    },
    decision: {
      baseUrl: typeof decision.baseUrl === 'string' ? decision.baseUrl.trim() : '',
      model: typeof decision.model === 'string' ? decision.model.trim() : '',
    },
    htmlExport,
    pet,
    federation,
    backup: normalizeBackup(obj.backup),
    terminalFocus: normalizeTerminalFocus(obj.terminalFocus),
    preview: normalizePreview(obj.preview),
    processInject: normalizeProcessInject(obj.processInject),
  };
}

/** preview 段归一：数值夹取（宽 320-1920 / 质量 10-100 / 帧率 1-60），坏值落默认。 */
export function normalizePreview(raw: unknown): PreviewSettings {
  const obj = (raw ?? {}) as Partial<PreviewSettings>;
  const clamp = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
  const browser = (obj.browser ?? {}) as Partial<PreviewSettings['browser']>;
  const desktop = (obj.desktop ?? {}) as Partial<PreviewSettings['desktop']>;
  return {
    browser: {
      maxWidth: clamp(browser.maxWidth, 320, 1920, DEFAULT_PREVIEW_SETTINGS.browser.maxWidth),
      quality: clamp(browser.quality, 10, 100, DEFAULT_PREVIEW_SETTINGS.browser.quality),
      fps: clamp(browser.fps, 1, 60, DEFAULT_PREVIEW_SETTINGS.browser.fps),
      transport: browser.transport === 'jpeg' ? 'jpeg' : 'webrtc',
    },
    desktop: {
      maxWidth: clamp(desktop.maxWidth, 320, 1920, DEFAULT_PREVIEW_SETTINGS.desktop.maxWidth),
      quality: clamp(desktop.quality, 10, 100, DEFAULT_PREVIEW_SETTINGS.desktop.quality),
      fps: clamp(desktop.fps, 1, 60, DEFAULT_PREVIEW_SETTINGS.desktop.fps),
    },
  };
}

function cloneProcessInjectRule(rule: ProcessInjectRule): ProcessInjectRule {
  return {
    ...rule,
    match: {
      ...(rule.match.command ? { command: rule.match.command } : {}),
      ...(rule.match.argsAll ? { argsAll: [...rule.match.argsAll] } : {}),
      ...(rule.match.argsNone ? { argsNone: [...rule.match.argsNone] } : {}),
      ...(rule.match.env ? { env: { ...rule.match.env } } : {}),
    },
    inject: {
      ...(rule.inject.args ? { args: [...rule.inject.args] } : {}),
      ...(rule.inject.env ? { env: { ...rule.inject.env } } : {}),
    },
  };
}

function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

function normalizeStringMap(raw: unknown, maxEntries = 50): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= maxEntries) break;
    if (typeof key !== 'string' || key.trim() === '' || typeof value !== 'string') continue;
    out[key.slice(0, 200)] = value.slice(0, 4000);
    count++;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** processInject 段归一：规则白名单化（正则必须合法、匹配条件与注入动作至少各有一项）。 */
export function normalizeProcessInject(raw: unknown): ProcessInjectSettings {
  if (raw === undefined || raw === null) {
    return {
      enabled: DEFAULT_PROCESS_INJECT_SETTINGS.enabled,
      rules: DEFAULT_PROCESS_INJECT_RULES.map(cloneProcessInjectRule),
    };
  }
  const obj = raw as Partial<ProcessInjectSettings>;
  const source = Array.isArray(obj.rules) ? obj.rules : DEFAULT_PROCESS_INJECT_RULES;
  const rules: ProcessInjectRule[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    if (rules.length >= 100) break;
    if (!item || typeof item !== 'object') continue;
    const r = item as Partial<ProcessInjectRule>;
    if (typeof r.id !== 'string' || r.id.trim() === '' || seen.has(r.id.trim())) continue;
    const id = r.id.trim().slice(0, 120);
    const matchRaw = (r.match ?? {}) as Partial<ProcessInjectMatch>;
    const command = typeof matchRaw.command === 'string' ? matchRaw.command.trim() : '';
    if (command && !isValidRegex(command)) continue;
    const regexList = (value: unknown): string[] | null => {
      if (value === undefined) return [];
      if (!Array.isArray(value)) return null;
      const out: string[] = [];
      for (const p of value) {
        if (typeof p !== 'string' || p.trim() === '') return null;
        const pattern = p.trim().slice(0, 2000);
        if (!isValidRegex(pattern)) return null;
        out.push(pattern);
        if (out.length >= 50) break;
      }
      return out;
    };
    const argsAll = regexList(matchRaw.argsAll);
    const argsNone = regexList(matchRaw.argsNone);
    if (argsAll === null || argsNone === null) continue;
    const matchEnv = normalizeStringMap(matchRaw.env);
    const match: ProcessInjectMatch = {
      ...(command ? { command } : {}),
      ...(argsAll.length > 0 ? { argsAll } : {}),
      ...(argsNone.length > 0 ? { argsNone } : {}),
      ...(matchEnv ? { env: matchEnv } : {}),
    };
    if (!match.command && !match.argsAll && !match.env) continue;
    const injectRaw = (r.inject ?? {}) as Partial<ProcessInjectAction>;
    const injectArgs = Array.isArray(injectRaw.args)
      ? injectRaw.args
          .filter((a): a is string => typeof a === 'string' && a.trim() !== '')
          .slice(0, 50)
          .map((a) => a.slice(0, 2000))
      : [];
    const injectEnv = normalizeStringMap(injectRaw.env);
    if (injectArgs.length === 0 && !injectEnv) continue;
    seen.add(id);
    rules.push({
      id,
      name: typeof r.name === 'string' && r.name.trim() !== '' ? r.name.trim().slice(0, 200) : id,
      ...(typeof r.description === 'string' && r.description.trim() !== ''
        ? { description: r.description.trim().slice(0, 1000) }
        : {}),
      enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
      ...(r.builtin === true ? { builtin: true } : {}),
      match,
      inject: {
        ...(injectArgs.length > 0 ? { args: injectArgs } : {}),
        ...(injectEnv ? { env: injectEnv } : {}),
      },
    });
  }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_PROCESS_INJECT_SETTINGS.enabled,
    rules,
  };
}

/** terminalFocus 段归一：布尔矫正，坏值落默认（开）。 */
function normalizeTerminalFocus(raw: unknown): TerminalFocusSettings {
  const obj = (raw ?? {}) as Partial<TerminalFocusSettings>;
  return {
    focusOnOpen:
      typeof obj.focusOnOpen === 'boolean'
        ? obj.focusOnOpen
        : DEFAULT_TERMINAL_FOCUS_SETTINGS.focusOnOpen,
  };
}

/** backup 段归一：布尔/0-23 小时矫正，坏值落默认。 */
function normalizeBackup(raw: unknown): BackupSettings {
  const obj = (raw ?? {}) as Partial<BackupSettings>;
  return {
    enabled:
      typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_BACKUP_SETTINGS.enabled,
    hour:
      Number.isInteger(obj.hour) && (obj.hour as number) >= 0 && (obj.hour as number) <= 23
        ? (obj.hour as number)
        : DEFAULT_BACKUP_SETTINGS.hour,
    includeHistory:
      typeof obj.includeHistory === 'boolean'
        ? obj.includeHistory
        : DEFAULT_BACKUP_SETTINGS.includeHistory,
    retentionDays:
      Number.isInteger(obj.retentionDays) &&
      (obj.retentionDays as number) >= 1 &&
      (obj.retentionDays as number) <= 365
        ? (obj.retentionDays as number)
        : DEFAULT_BACKUP_SETTINGS.retentionDays,
  };
}

// ---------------------------------------------------------------------------
// 存储：daemon 数据库 settings key-value 表（不写任何配置文件）
// ---------------------------------------------------------------------------

/** 配置 key 约定（读写单点，避免字面量散落）。 */
const KEYS = {
  terminalPreset: 'terminal.preset',
  terminalCustomCommand: 'terminal.customCommand',
  terminalWebShell: 'terminal.webShell',
  locale: 'locale',
  hooksEnabled: 'hooks.enabled',
  eventRetentionDays: 'events.retentionDays',
  sessionIdleDays: 'sessions.idleDays',
  sessionArchiveDays: 'sessions.archiveDays',
  extensionStaleMs: 'extensions.staleMs',
  startupLaunchOnLogin: 'startup.launchOnLogin',
  serverBindHost: 'server.bindHost',
  aiBaseUrl: 'ai.baseUrl',
  aiModel: 'ai.model',
  decisionBaseUrl: 'decision.baseUrl',
  decisionModel: 'decision.model',
  /** 整段 JSON（首个非标量键）：头配置是一组对象，不为它单开表。 */
  htmlExport: 'htmlExport',
  /** 整段 JSON：宠物窗配置（开关/选宠/提醒）。 */
  pet: 'pet.config',
  /** 整段 JSON：联邦与 mTCP 发现（discovery/enabled 两个布尔）。 */
  federation: 'federation.config',
  /** 整段 JSON：每日自动备份（enabled/hour/includeHistory）。 */
  backup: 'backup.config',
  /** 整段 JSON：终端开窗行为（focusOnOpen）。 */
  terminalFocus: 'terminal.focusConfig',
  /** 整段 JSON：会话自动拉起（enabled/reasons）。 */
  autoRevive: 'sessions.autoRevive',
  /** 整段 JSON：实时预览画质与传输。 */
  preview: 'preview.config',
  /** 整段 JSON：进程注入规则。 */
  processInject: 'processInject.config',
} as const;

/** 测试注入（内存库）；null = 未注入。 */
let settingsDb: DatabaseSync | null = null;

/** hooks.enabled 热路径缓存（ingest 每事件读）：键 = 注入库实例，写入即失效。 */
let hooksEnabledCache: { db: DatabaseSync | null; value: boolean } | null = null;

/** sessions.archiveDays 热路径缓存（/sessions 每次列表读）：同上，写入即失效。 */
let archiveDaysCache: { db: DatabaseSync | null; value: number } | null = null;

export function setDaemonSettingsDb(db: DatabaseSync | null): void {
  settingsDb = db;
  hooksEnabledCache = null;
  archiveDaysCache = null;
}

/**
 * 取库执行：注入库直用（生命周期归注入方）；未注入（CLI/隔离 e2e）开
 * 短连接用完即关——不缓存句柄，避免 Windows 上文件句柄占用阻断清理。
 */
function withDb<T>(fn: (db: DatabaseSync) => T): T {
  if (settingsDb) return fn(settingsDb);
  const db = openDatabase(getDbPath());
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 全表读为 map（配置体量小，整读即可）。 */
function readMap(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  return new Map(rows.map((r) => [r.key, r.value]));
}

/** map → DaemonSettings：缺 key 不传该段（mergeDefaults 落默认），坏值自愈。 */
function fromMap(map: Map<string, string>): DaemonSettings {
  return mergeDefaults({
    terminal: {
      preset: map.get(KEYS.terminalPreset),
      customCommand: map.get(KEYS.terminalCustomCommand),
      webShell: map.get(KEYS.terminalWebShell),
    },
    locale: map.get(KEYS.locale),
    ...(map.has(KEYS.hooksEnabled)
      ? { hooks: { enabled: map.get(KEYS.hooksEnabled) === 'true' } }
      : {}),
    ...(map.has(KEYS.eventRetentionDays)
      ? { events: { retentionDays: Number(map.get(KEYS.eventRetentionDays)) } }
      : {}),
    ...(map.has(KEYS.sessionIdleDays) || map.has(KEYS.sessionArchiveDays) || map.has(KEYS.autoRevive)
      ? {
          sessions: {
            ...(map.has(KEYS.sessionIdleDays)
              ? { idleDays: Number(map.get(KEYS.sessionIdleDays)) }
              : {}),
            ...(map.has(KEYS.sessionArchiveDays)
              ? { archiveDays: Number(map.get(KEYS.sessionArchiveDays)) }
              : {}),
            ...(jsonOf(map.get(KEYS.autoRevive)) != null
              ? { autoRevive: jsonOf(map.get(KEYS.autoRevive)) as Partial<AutoReviveSettings> }
              : {}),
          },
        }
      : {}),
    ...(map.has(KEYS.extensionStaleMs)
      ? { extensions: { staleMs: Number(map.get(KEYS.extensionStaleMs)) } }
      : {}),
    ...(map.has(KEYS.startupLaunchOnLogin)
      ? { startup: { launchOnLogin: map.get(KEYS.startupLaunchOnLogin) === 'true' } }
      : {}),
    ...(map.has(KEYS.serverBindHost)
      ? { server: { bindHost: map.get(KEYS.serverBindHost)! } }
      : {}),
    ...(map.has(KEYS.aiBaseUrl) || map.has(KEYS.aiModel)
      ? { ai: { baseUrl: map.get(KEYS.aiBaseUrl) ?? '', model: map.get(KEYS.aiModel) ?? '' } }
      : {}),
    ...(map.has(KEYS.decisionBaseUrl) || map.has(KEYS.decisionModel)
      ? {
          decision: {
            baseUrl: map.get(KEYS.decisionBaseUrl) ?? '',
            model: map.get(KEYS.decisionModel) ?? '',
          },
        }
      : {}),
    // 整段 JSON：坏 JSON 当没有这一段（mergeDefaults 落默认），不让一行脏数据废掉全部设置
    ...(jsonOf(map.get(KEYS.htmlExport)) != null
      ? { htmlExport: jsonOf(map.get(KEYS.htmlExport)) as Partial<HtmlExportSettings> }
      : {}),
    ...(jsonOf(map.get(KEYS.pet)) != null
      ? { pet: jsonOf(map.get(KEYS.pet)) as Partial<PetSettings> }
      : {}),
    ...(jsonOf(map.get(KEYS.federation)) != null
      ? { federation: jsonOf(map.get(KEYS.federation)) as Partial<FederationSettings> }
      : {}),
    ...(jsonOf(map.get(KEYS.backup)) != null
      ? { backup: jsonOf(map.get(KEYS.backup)) as Partial<BackupSettings> }
      : {}),
    ...(jsonOf(map.get(KEYS.terminalFocus)) != null
      ? { terminalFocus: jsonOf(map.get(KEYS.terminalFocus)) as Partial<TerminalFocusSettings> }
      : {}),
    ...(jsonOf(map.get(KEYS.preview)) != null
      ? { preview: jsonOf(map.get(KEYS.preview)) as Partial<PreviewSettings> }
      : {}),
    ...(jsonOf(map.get(KEYS.processInject)) != null
      ? { processInject: jsonOf(map.get(KEYS.processInject)) as Partial<ProcessInjectSettings> }
      : {}),
  });
}

/** 设置表里的 JSON blob：解析不出（或不是对象）即 null。 */
function jsonOf(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed != null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** DaemonSettings → 全量 key 条目（写入是整体覆盖）。 */
function toEntries(settings: DaemonSettings): [string, string][] {
  return [
    [KEYS.terminalPreset, settings.terminal.preset],
    [KEYS.terminalCustomCommand, settings.terminal.customCommand],
    [KEYS.terminalWebShell, settings.terminal.webShell ?? ''],
    [KEYS.locale, settings.locale],
    [KEYS.hooksEnabled, String(settings.hooks.enabled)],
    [
      KEYS.eventRetentionDays,
      String(settings.events?.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS),
    ],
    [
      KEYS.sessionIdleDays,
      String(settings.sessions?.idleDays ?? DEFAULT_SESSION_IDLE_DAYS),
    ],
    [
      KEYS.sessionArchiveDays,
      String(settings.sessions?.archiveDays ?? DEFAULT_SESSION_ARCHIVE_DAYS),
    ],
    [
      KEYS.autoRevive,
      JSON.stringify(settings.sessions?.autoRevive ?? DEFAULT_AUTO_REVIVE_SETTINGS),
    ],
    [
      KEYS.extensionStaleMs,
      String(settings.extensions?.staleMs ?? DEFAULT_EXTENSIONS_SETTINGS.staleMs),
    ],
    [KEYS.startupLaunchOnLogin, String(settings.startup?.launchOnLogin ?? false)],
    [KEYS.serverBindHost, settings.server?.bindHost ?? DEFAULT_BIND_HOST],
    [KEYS.aiBaseUrl, settings.ai?.baseUrl ?? ''],
    [KEYS.aiModel, settings.ai?.model ?? ''],
    [KEYS.decisionBaseUrl, settings.decision?.baseUrl ?? ''],
    [KEYS.decisionModel, settings.decision?.model ?? ''],
    [
      KEYS.htmlExport,
      JSON.stringify(settings.htmlExport ?? DEFAULT_HTML_EXPORT_SETTINGS),
    ],
    [KEYS.pet, JSON.stringify(settings.pet ?? DEFAULT_PET_SETTINGS)],
    [
      KEYS.federation,
      JSON.stringify(settings.federation ?? DEFAULT_FEDERATION_SETTINGS),
    ],
    [KEYS.backup, JSON.stringify(settings.backup ?? DEFAULT_BACKUP_SETTINGS)],
    [
      KEYS.terminalFocus,
      JSON.stringify(settings.terminalFocus ?? DEFAULT_TERMINAL_FOCUS_SETTINGS),
    ],
    [KEYS.preview, JSON.stringify(settings.preview ?? DEFAULT_PREVIEW_SETTINGS)],
    [
      KEYS.processInject,
      JSON.stringify(settings.processInject ?? DEFAULT_PROCESS_INJECT_SETTINGS),
    ],
  ];
}

/** 事务全量 upsert（整体覆盖，避免半套配置）。 */
function writeMap(db: DatabaseSync, entries: [string, string][]): void {
  const stmt = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  // IMMEDIATE 而非裸 BEGIN：deferred 事务在写升级那一刻才取写锁，busy_timeout
  // 对该场景不重试（实测 SQLITE_BUSY 直接抛）；IMMEDIATE 把取锁挪到事务开头，
  // 由 busy_timeout 正常等待重试。
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [key, value] of entries) stmt.run(key, value);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function read(): DaemonSettings {
  try {
    return withDb((db) => fromMap(readMap(db)));
  } catch {
    return DEFAULT_DAEMON_SETTINGS; // 库不可用/表缺行：回默认，绝不抛
  }
}

/** Read daemon settings; missing/corrupt entries fall back to defaults. */
export async function readDaemonSettings(): Promise<DaemonSettings> {
  return read();
}

/**
 * 同步读（hook_events 被动清理用：insert 是同步写路径，且仅跨天首条
 * 写入时读一次）。语义与 readDaemonSettings 一致。
 */
export function readDaemonSettingsSync(): DaemonSettings {
  return read();
}

/**
 * hooks.enabled 快速读（POST /hooks 每事件调用）：进程内唯一写点是
 * writeDaemonSettings（写即失效），故缓存与全量读等值，省一次 SELECT+merge。
 */
export function readHooksEnabled(): boolean {
  const cached = hooksEnabledCache;
  if (cached && cached.db === settingsDb) return cached.value;
  const value = read().hooks.enabled;
  hooksEnabledCache = { db: settingsDb, value };
  return value;
}

/**
 * sessions.archiveDays 快速读（/sessions 每次列表调用）：进程内唯一写点是
 * writeDaemonSettings（写即失效），故缓存与全量读等值，省一次 SELECT+merge。
 */
export function readSessionArchiveDays(): number {
  const cached = archiveDaysCache;
  if (cached && cached.db === settingsDb) return cached.value;
  const value = read().sessions?.archiveDays ?? 0;
  archiveDaysCache = { db: settingsDb, value };
  return value;
}

/** Persist daemon settings (defaults merged over the input). */
export async function writeDaemonSettings(settings: DaemonSettings): Promise<DaemonSettings> {
  const normalized = mergeDefaults(settings);
  withDb((db) => writeMap(db, toEntries(normalized)));
  hooksEnabledCache = null;
  archiveDaysCache = null;
  return normalized;
}
