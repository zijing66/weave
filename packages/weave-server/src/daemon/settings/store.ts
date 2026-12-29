import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import { getDbPath } from '../../db/paths.js';
import { DEFAULT_BIND_HOST } from '../port.js';
import { mergeDefaults } from './normalize.js';
import { DEFAULT_PREVIEW_SETTINGS, type PreviewSettings } from './preview.js';
import { DEFAULT_PROCESS_INJECT_SETTINGS, type ProcessInjectSettings } from './process-inject.js';
import { DEFAULT_TERMINAL_FOCUS_SETTINGS, type TerminalFocusSettings } from './terminal.js';
import {
  DEFAULT_ARTIFACTS_SETTINGS,
  DEFAULT_AUTO_REVIVE_SETTINGS,
  DEFAULT_BACKUP_SETTINGS,
  DEFAULT_DAEMON_SETTINGS,
  DEFAULT_EVENT_RETENTION_DAYS,
  DEFAULT_EXTENSIONS_SETTINGS,
  DEFAULT_FEDERATION_SETTINGS,
  DEFAULT_HTML_EXPORT_SETTINGS,
  DEFAULT_MEMORY_PRESSURE_SETTINGS,
  DEFAULT_PET_SETTINGS,
  DEFAULT_SESSION_ARCHIVE_DAYS,
  DEFAULT_SESSION_IDLE_DAYS,
  type ArtifactsSettings,
  type AutoReviveSettings,
  type BackupSettings,
  type DaemonSettings,
  type FederationSettings,
  type HtmlExportSettings,
  type MemoryPressureSettings,
  type PetSettings,
} from './schema.js';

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
  /** 整段 JSON：内存压力 LRU 回收设置。 */
  memoryPressure: 'sessions.memoryPressure',
  /** 整段 JSON：实时预览画质与传输。 */
  preview: 'preview.config',
  /** 整段 JSON：进程注入规则。 */
  processInject: 'processInject.config',
  /** 整段 JSON：架构分析设置。 */
  architecture: 'architecture.config',
  /** 整段 JSON：会话输出产物扩展名配置。 */
  artifacts: 'artifacts.config',
} as const;

/** 测试注入（内存库）；null = 未注入。 */
let settingsDb: DatabaseSync | null = null;

/** hooks.enabled 热路径缓存（ingest 每事件读）：键 = 注入库实例，写入即失效。 */
let hooksEnabledCache: { db: DatabaseSync | null; value: boolean } | null = null;

/** sessions.archiveDays 热路径缓存（/sessions 每次列表读）：同上，写入即失效。 */
let archiveDaysCache: { db: DatabaseSync | null; value: number } | null = null;

/** sessions.idleDays 热路径缓存（listWithCounts 逐行算 autoDeleteAt 用）：同上。 */
let idleDaysCache: { db: DatabaseSync | null; value: number } | null = null;

export function setDaemonSettingsDb(db: DatabaseSync | null): void {
  settingsDb = db;
  hooksEnabledCache = null;
  archiveDaysCache = null;
  idleDaysCache = null;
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
    ...(map.has(KEYS.sessionIdleDays) ||
    map.has(KEYS.sessionArchiveDays) ||
    map.has(KEYS.autoRevive) ||
    map.has(KEYS.memoryPressure)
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
            ...(jsonOf(map.get(KEYS.memoryPressure)) != null
              ? { memoryPressure: jsonOf(map.get(KEYS.memoryPressure)) as Partial<MemoryPressureSettings> }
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
    ...(jsonOf(map.get(KEYS.architecture)) != null
      ? { architecture: jsonOf(map.get(KEYS.architecture)) as Partial<NonNullable<DaemonSettings['architecture']>> }
      : {}),
    ...(jsonOf(map.get(KEYS.artifacts)) != null
      ? { artifacts: jsonOf(map.get(KEYS.artifacts)) as Partial<ArtifactsSettings> }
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
      KEYS.memoryPressure,
      JSON.stringify(settings.sessions?.memoryPressure ?? DEFAULT_MEMORY_PRESSURE_SETTINGS),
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
    [
      KEYS.architecture,
      JSON.stringify(settings.architecture ?? DEFAULT_DAEMON_SETTINGS.architecture),
    ],
    [KEYS.artifacts, JSON.stringify(settings.artifacts ?? DEFAULT_ARTIFACTS_SETTINGS)],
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

/**
 * sessions.idleDays 快速读（listWithCounts 逐行算 autoDeleteAt 调用）：进程内
 * 唯一写点是 writeDaemonSettings（写即失效），缓存与全量读等值。
 */
export function readSessionIdleDays(): number {
  const cached = idleDaysCache;
  if (cached && cached.db === settingsDb) return cached.value;
  const value = read().sessions?.idleDays ?? DEFAULT_SESSION_IDLE_DAYS;
  idleDaysCache = { db: settingsDb, value };
  return value;
}

/** Persist daemon settings (defaults merged over the input). */
export async function writeDaemonSettings(settings: DaemonSettings): Promise<DaemonSettings> {
  const normalized = mergeDefaults(settings);
  withDb((db) => writeMap(db, toEntries(normalized)));
  hooksEnabledCache = null;
  archiveDaysCache = null;
  idleDaysCache = null;
  return normalized;
}
