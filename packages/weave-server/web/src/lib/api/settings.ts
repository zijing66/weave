/** 设置域：daemon 设置（终端预设/locale/AI/导出头）、采集开关与项目同步位。 */

import { apiFetch, API_BASE } from './client';
import type { Harness } from '@weavecode/core/harness';

export interface ProjectConfig {
  lastSyncAt: string | null;
}

/** Which terminal "open in terminal" launches; presets are platform-scoped. */
export type TerminalPreset =
  | 'web'
  | 'auto'
  | 'wt'
  | 'powershell'
  | 'cmd'
  | 'terminal'
  | 'iterm'
  | 'gnome'
  | 'konsole'
  | 'wezterm'
  | 'ghostty'
  | 'custom';

export interface TerminalSettings {
  preset: TerminalPreset;
  /** Template for `custom`; `{path}` is replaced with the quoted directory. */
  customCommand: string;
  /** Web 终端打开的 shell 命令行；空 = 平台默认。 */
  webShell?: string;
}

/** 设置页可选的 Web 终端壳（服务端探测本机实装项，web 只渲染）。 */
export interface WebShellChoice {
  command: string;
  label: string;
}

/** mirror of packages/weave-server/src/daemon/settings.ts — 保持同步
 * （web 不能 import 含 node:fs 的 workspace 包，服务端 mergeDefaults
 * 白名单会把非法值规范化，漂移可自愈）。 */
export type Locale = 'zh-CN' | 'en';

export interface DaemonSettings {
  terminal: TerminalSettings;
  locale: Locale;
  /** mirror of packages/weave-server/src/daemon/settings.ts — 保持同步。 */
  hooks: { enabled: boolean };
  /** 开机自启 daemon（默认关）。 */
  startup?: { launchOnLogin: boolean };
  /** 监听绑定地址（默认 0.0.0.0）；单端口 HTTPS，不再有独立 TLS 端口。 */
  server?: { bindHost: string };
  /**
   * AI 助手（OpenAI 兼容端点）。地址/模型是非密配置；`apiKey` 服务端拆存
   * `<dataDir>/ai.json`（0600），GET 回显（设置页掩码展示）、PUT 原样写回，
   * `apiKeySet` 是服务端派生布尔。
   */
  ai?: { baseUrl: string; model: string; apiKey?: string | null; apiKeySet?: boolean };
  /**
   * 决策模型（Jev 兼容 / System One 接口，编排条件边判断）。同 ai 段口径：
   * 地址/模型非密，`apiKey` 拆存 `<dataDir>/decision.json`、GET 回显，
   * `apiKeySet` 服务端派生。
   */
  decision?: { baseUrl: string; model: string; apiKey?: string | null; apiKeySet?: boolean };
  /** 对话导出 HTML 的自定义头：多份保存、一份在用（activeId 为空 = 不带自定义头）。 */
  htmlExport?: HtmlExportSettings;
  /** 桌面宠物窗（开关/选宠/提醒——读时归一化）。 */
  pet?: PetSettings;
  /** 联邦与 mTCP 发现（默认关——pairing 显式授权；mirror of daemon settings）。 */
  federation?: { discovery: boolean; enabled: boolean; autoAccept?: boolean };
  /** 终端开窗行为：落子后把隐藏的目标窗拉回可见（默认开；mirror of daemon settings）。 */
  terminalFocus?: { focusOnOpen: boolean };
  /** 实时预览画质与传输（mirror of daemon settings）。 */
  preview?: {
    browser: { maxWidth: number; quality: number; fps: number; transport: 'webrtc' | 'jpeg' };
    desktop: { maxWidth: number; quality: number; fps: number };
  };
  /** 架构分析设置（mirror of daemon settings；M1/M2）。 */
  architecture?: ArchitectureSettings;
  /** 会话输出产物扩展名（mirror of daemon settings）。 */
  artifacts?: { extensions: string[] };
  /** 进程注入规则（mirror of daemon settings；全局管理入口读写 /process-inject）。 */
  processInject?: ProcessInjectSettings;
  /** 每日自动备份设置（mirror of daemon settings；统一保存走 PUT /settings）。 */
  backup?: BackupSettings;
  /** 事件保留天数（mirror of daemon settings）。 */
  events?: { retentionDays: number };
  /** mirror of daemon settings（web 不能 import 含 node:fs 的包）。 */
  sessions?: {
    idleDays: number;
    archiveDays?: number;
    autoRevive?: { enabled: boolean; reasons: ReadonlyArray<'abnormalEnd' | 'crons' | 'aborted'> };
    memoryPressure?: MemoryPressureSettings;
  };
}

export interface MemoryPressureSettings {
  enabled: boolean;
  intervalMs: number;
  lowAvailablePercent: number;
  highAvailablePercent: number;
  minIdleMs: number;
  maxEvictPerRound: number;
  cooldownMs: number;
}

/** 一份自定义头（原样注入导出 HTML 的 `</head>` 之前；只在导出文件里生效）。 */

export interface ArchitectureSettings {
  enabled: boolean;
  cache: { location: 'project' | 'global'; analysisMaxBytes: number };
  providers: { extraPaths: string[]; extraPackages: string[]; disabled: string[]; devWatch?: boolean };
  semanticReview: {
    enabled: boolean;
    sendSourceSnippets: boolean;
    maxCharsPerFile: number;
    maxFilesPerRun: number;
    maxCharsPerRun: number;
    timeoutMs: number;
    maxRunsPerHour: number;
    cacheTtlMs: number;
    promptVersion: string;
  };
  hookContext: { enabled: boolean; maxChars: number };
  runtimeEvidence?: { enabled: boolean; maxEntries: number };
  autoIndex?: { enabled: boolean; delayMs: number };
  healthThresholds?: Record<string, { warning?: number; error?: number; comparator?: 'gt' | 'gte' | 'lt' | 'lte' }>;
}

export interface HtmlExportProfile {
  id: string;
  name: string;
  head: string;
}

export interface HtmlExportSettings {
  activeId: string | null;
  profiles: HtmlExportProfile[];
}

export interface ProcessInjectMatch {
  command?: string;
  argsAll?: string[];
  argsNone?: string[];
  env?: Record<string, string>;
}

export interface ProcessInjectAction {
  args?: string[];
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

/** 桌面宠物窗配置（mirror of `PetSettings` in daemon/settings.ts — 保持同步）。 */
export interface PetSettings {
  enabled: boolean;
  petId: string;
  notifications: boolean;
}

export interface TerminalPresetMeta {
  id: TerminalPreset;
  label: string;
}

/** GET /settings 附带的对外访问地址（服务端 accessUrls 派生，全部 IP × 已开协议）。 */
export interface AccessUrl {
  url: string;
  protocol: 'http' | 'https';
  /** local = 本机回环；lan = 局域网其他设备可达。 */
  scope: 'local' | 'lan';
}

export interface DaemonSettingsBundle {
  settings: DaemonSettings;
  presets: TerminalPresetMeta[];
  /** Web 终端壳候选（旧 daemon 不带 → undefined）。 */
  webShells?: WebShellChoice[];
  platform: string;
  urls?: AccessUrl[];
  /** daemon 版本（设置页「关于」展示面；旧 daemon 不带 → undefined）。 */
  version?: string;
  /** 仓库主页（设置页「关于」展示面）。 */
  repoUrl?: string;
  /** 内置进程注入规则（设置页草稿态「恢复内置规则」合并用）。 */
  processInjectBuiltins?: ProcessInjectRule[];
}

/** user 档采集状态行（GET/PUT /capture；§6-2d 安装即启用，无独立开关位）。 */
export interface CaptureRow {
  harness: Harness;
  /** user settings 采集组已写入（= 全项目事件都被采集）。 */
  installed: boolean;
  /** user 级 helper 脚本就位（installed 而脚本缺 = 半安装，重开开关即修复）。 */
  helperPresent: boolean;
}

// ---- 每日自动备份（mirror of daemon/backup.ts — 保持同步）----

export interface BackupSettings {
  enabled: boolean;
  /** 每日触发时刻（小时 0-23）。 */
  hour: number;
  /** 历史会话域随包（气泡 + 上传图同进同退）。 */
  includeHistory: boolean;
  /** 备份包滚动保留天数（1-365）。 */
  retentionDays: number;
}

export interface BackupProgress {
  phase: 'tables' | 'market' | 'uploads' | 'finalize';
  ratio: number;
  etaSeconds: number | null;
}

export interface BackupStatus {
  running: boolean;
  startedAt: string | null;
  progress: BackupProgress | null;
  lastResult: { file: string; bytes: number; durationMs: number; tables: number; marketRepos: number; marketSkipped: number } | null;
  lastError: string | null;
}

export interface BackupPackage {
  name: string;
  bytes: number;
  at: string;
}

export interface BackupStatusBundle {
  status: BackupStatus;
  settings: BackupSettings;
  /** `light=1`（秒级轮询）时服务端省略清单。 */
  packages?: BackupPackage[];
}

export interface BackupResult {
  file: string;
  bytes: number;
  durationMs: number;
  tables: number;
  marketRepos: number;
  marketSkipped: number;
}

export const settingsApi = {
  /** Daemon-level settings (terminal preset) plus this platform's options. */
  getDaemonSettings: (): Promise<DaemonSettingsBundle> =>
    apiFetch<DaemonSettingsBundle>('/settings'),
  putDaemonSettings: (settings: Partial<DaemonSettings>): Promise<DaemonSettings> =>
    apiFetch<DaemonSettings>('/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  // ---- 每日自动备份（/backup/*；缺引擎 503 时前端隐藏面板）----
  /** 运行态（含进度/ETA）+ 备份设置 + 包清单，一处取齐；`light` 省包清单（秒级轮询用）。 */
  getBackupStatus: (light?: boolean): Promise<BackupStatusBundle> =>
    apiFetch<BackupStatusBundle>(`/backup/status${light ? '?light=1' : ''}`),
  /** 手动触发（includeHistory 缺省从设置带）。忙时 409。 */
  runBackup: (includeHistory?: boolean): Promise<{ result: BackupResult }> =>
    apiFetch<{ result: BackupResult }>('/backup/run', {
      method: 'POST',
      body: JSON.stringify(includeHistory === undefined ? {} : { includeHistory }),
    }),
  putBackupSettings: (backup: BackupSettings): Promise<{ settings: BackupSettings }> =>
    apiFetch<{ settings: BackupSettings }>('/backup/settings', {
      method: 'PUT',
      body: JSON.stringify(backup),
    }),
  /** 还原约单（confirm 逐字校验；安全备份后优雅停机，daemon 重启时真覆写）。 */
  restoreBackup: (file: string, confirm: string): Promise<{ ok: boolean; safetyBackup: string; restarted: boolean }> =>
    apiFetch<{ ok: boolean; safetyBackup: string; restarted: boolean }>('/backup/restore', {
      method: 'POST',
      body: JSON.stringify({ file, confirm }),
    }),
  /** user 档采集状态行（§6-2d：跨项目事件采集的地基）。 */
  getCapture: (): Promise<CaptureRow[]> =>
    apiFetch<{ rows: CaptureRow[] }>('/capture').then((r) => r.rows),
  putCapture: (harness: Harness, enabled: boolean): Promise<CaptureRow> =>
    apiFetch<CaptureRow>('/capture', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness, enabled }),
    }),
  getProjectConfig: (projectId: number): Promise<ProjectConfig> =>
    apiFetch<ProjectConfig>(`/projects/${projectId}/config`),
  putProjectConfig: (projectId: number, config: ProjectConfig): Promise<Response> =>
    fetch(`${API_BASE}/projects/${projectId}/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    }),
  getProcessInject: (): Promise<{ processInject: ProcessInjectSettings }> =>
    apiFetch<{ processInject: ProcessInjectSettings }>('/process-inject'),
  putProcessInject: (processInject: ProcessInjectSettings): Promise<{ processInject: ProcessInjectSettings }> =>
    apiFetch<{ processInject: ProcessInjectSettings }>('/process-inject', {
      method: 'PUT',
      body: JSON.stringify(processInject),
    }),
  resetProcessInjectBuiltins: (): Promise<{ processInject: ProcessInjectSettings }> =>
    apiFetch<{ processInject: ProcessInjectSettings }>('/process-inject/reset-builtins', {
      method: 'POST',
    }),
};
