import { DEFAULT_BIND_HOST } from '../port.js';
import {
  DEFAULT_TERMINAL_FOCUS_SETTINGS,
  DEFAULT_TERMINAL_SETTINGS,
  type TerminalFocusSettings,
  type TerminalSettings,
} from './terminal.js';
import { DEFAULT_PREVIEW_SETTINGS, type PreviewSettings } from './preview.js';
import { DEFAULT_PROCESS_INJECT_SETTINGS, type ProcessInjectSettings } from './process-inject.js';

/**
 * Daemon-level settings (as opposed to per-project or harness settings):
 * machine-local preferences for the dashboard itself.
 *
 * Stored in the daemon database — a generic `settings` key-value table
 * (config unified into the DB; no config files are written or read).
 * Values are text; reads run mergeDefaults so missing/corrupt entries
 * heal to the defaults. Keys are declared in KEYS and written as a full set.
 */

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
  /** 架构分析（缓存位置/Provider/AI 审查/Hook 注入——读时归一化）。 */
  architecture?: ArchitectureSettings;
  /** 会话输出产物（按扩展名识别并落库索引——读时归一化）。 */
  artifacts?: ArtifactsSettings;
}

export interface ArtifactsSettings {
  extensions: string[];
}

export const DEFAULT_ARTIFACTS_SETTINGS: ArtifactsSettings = {
  extensions: ['md', 'docx', 'pdf'],
};

export interface ArchitectureCacheSettings {
  location: 'project' | 'global';
  analysisMaxBytes: number;
}

export interface ArchitectureProvidersSettings {
  extraPaths: string[];
  extraPackages: string[];
  disabled: string[];
  devWatch?: boolean;
  languageOverrides?: Record<string, string[]>;
}

export interface ArchitectureSemanticReviewSettings {
  enabled: boolean;
  sendSourceSnippets: boolean;
  maxCharsPerFile: number;
  maxFilesPerRun: number;
  maxCharsPerRun: number;
  timeoutMs: number;
  maxRunsPerHour: number;
  cacheTtlMs: number;
  promptVersion: string;
}

export interface ArchitectureHookContextSettings {
  enabled: boolean;
  maxChars: number;
}

export interface ArchitectureRuntimeEvidenceSettings {
  enabled: boolean;
  maxEntries: number;
}

export interface ArchitectureAutoIndexSettings {
  enabled: boolean;
  delayMs: number;
}

export interface ArchitectureHealthThreshold {
  warning?: number;
  error?: number;
  comparator?: 'gt' | 'gte' | 'lt' | 'lte';
}

export interface ArchitectureSettings {
  enabled: boolean;
  cache: ArchitectureCacheSettings;
  providers: ArchitectureProvidersSettings;
  semanticReview: ArchitectureSemanticReviewSettings;
  hookContext: ArchitectureHookContextSettings;
  runtimeEvidence?: ArchitectureRuntimeEvidenceSettings;
  autoIndex?: ArchitectureAutoIndexSettings;
  healthThresholds?: Record<string, ArchitectureHealthThreshold>;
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
  /** 系统内存压力触发的 LRU 会话回收（可用物理内存低于阈值时淘汰闲置会话进程）。 */
  memoryPressure?: MemoryPressureSettings;
}

export interface MemoryPressureSettings {
  enabled: boolean;
  /** 检查间隔（ms）。 */
  intervalMs: number;
  /** 可用物理内存占比低于此值进入压力态并开始回收。 */
  lowAvailablePercent: number;
  /** 可用物理内存占比恢复到此值以上退出压力态（迟滞）。 */
  highAvailablePercent: number;
  /** 会话最近活跃距今不足此时长不淘汰（保护刚被操作的会话）。 */
  minIdleMs: number;
  /** 每轮最多淘汰几个会话。 */
  maxEvictPerRound: number;
  /** 两次淘汰批次之间的冷却（ms）。 */
  cooldownMs: number;
}

export const DEFAULT_MEMORY_PRESSURE_SETTINGS: MemoryPressureSettings = {
  enabled: true,
  intervalMs: 30_000,
  lowAvailablePercent: 10,
  highAvailablePercent: 15,
  minIdleMs: 10 * 60_000,
  maxEvictPerRound: 1,
  cooldownMs: 60_000,
};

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
  memoryPressure: DEFAULT_MEMORY_PRESSURE_SETTINGS,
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

export const DEFAULT_ARCHITECTURE_SETTINGS: ArchitectureSettings = {
  enabled: true,
  cache: {
    location: 'project',
    analysisMaxBytes: 256 * 1024 * 1024,
  },
  providers: {
    extraPaths: [],
    extraPackages: [],
    disabled: [],
    devWatch: false,
    languageOverrides: {},
  },
  semanticReview: {
    enabled: false,
    sendSourceSnippets: false,
    maxCharsPerFile: 8000,
    maxFilesPerRun: 20,
    maxCharsPerRun: 60000,
    timeoutMs: 60000,
    maxRunsPerHour: 10,
    cacheTtlMs: 86_400_000,
    promptVersion: 'arch-review-v1',
  },
  hookContext: {
    enabled: false,
    maxChars: 4000,
  },
  runtimeEvidence: {
    enabled: false,
    maxEntries: 1000,
  },
  autoIndex: {
    enabled: true,
    delayMs: 3000,
  },
  healthThresholds: {},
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
  architecture: DEFAULT_ARCHITECTURE_SETTINGS,
  artifacts: DEFAULT_ARTIFACTS_SETTINGS,
};

/** Coerce a stored locale to a supported one (whitelist, never throws). */
export function resolveLocale(raw: unknown): Locale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(raw as string)
    ? (raw as Locale)
    : DEFAULT_LOCALE;
}
