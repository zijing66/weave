import {
  ALL_TERMINAL_PRESETS,
  DEFAULT_TERMINAL_SETTINGS,
  normalizeTerminalFocus,
  type TerminalPreset,
  type TerminalSettings,
} from './terminal.js';
import { normalizePreview } from './preview.js';
import { normalizeProcessInject } from './process-inject.js';
import {
  DEFAULT_AUTO_REVIVE_SETTINGS,
  DEFAULT_ARCHITECTURE_SETTINGS,
  DEFAULT_ARTIFACTS_SETTINGS,
  DEFAULT_BACKUP_SETTINGS,
  DEFAULT_EVENTS_SETTINGS,
  DEFAULT_EXTENSIONS_SETTINGS,
  DEFAULT_FEDERATION_SETTINGS,
  DEFAULT_HOOKS_SETTINGS,
  DEFAULT_MEMORY_PRESSURE_SETTINGS,
  DEFAULT_PET_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SESSION_ARCHIVE_DAYS,
  DEFAULT_SESSIONS_SETTINGS,
  DEFAULT_STARTUP_SETTINGS,
  resolveLocale,
  type AiSettings,
  type ArchitectureSettings,
  type ArtifactsSettings,
  type AutoReviveReason,
  type AutoReviveSettings,
  type BackupSettings,
  type DaemonSettings,
  type DecisionSettings,
  type EventsSettings,
  type ExtensionsSettings,
  type FederationSettings,
  type HooksSettings,
  type HtmlExportProfile,
  type HtmlExportSettings,
  type MemoryPressureSettings,
  type PetSettings,
  type ServerSettings,
  type SessionsSettings,
  type StartupSettings,
} from './schema.js';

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

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (!value) continue;
    seen.add(value);
    if (seen.size >= 100) break;
  }
  return [...seen];
}

function normalizePositiveInt(raw: unknown, fallback: number): number {
  return Number.isInteger(raw) && (raw as number) > 0 ? (raw as number) : fallback;
}

function normalizeLanguageOverrides(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [language, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = language.trim().toLowerCase();
    if (!key || !/^[a-z0-9._-]{1,64}$/.test(key)) continue;
    if (!Array.isArray(value)) continue;
    out[key] = normalizeStringList(value);
    if (Object.keys(out).length >= 100) break;
  }
  return out;
}

function normalizeHealthThresholds(raw: unknown): ArchitectureSettings['healthThresholds'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, { warning?: number; error?: number; comparator?: 'gt' | 'gte' | 'lt' | 'lte' }> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const v = value as Record<string, unknown>;
    const entry: { warning?: number; error?: number; comparator?: 'gt' | 'gte' | 'lt' | 'lte' } = {};
    if (typeof v.warning === 'number' && Number.isFinite(v.warning)) entry.warning = v.warning;
    if (typeof v.error === 'number' && Number.isFinite(v.error)) entry.error = v.error;
    if (v.comparator === 'gt' || v.comparator === 'gte' || v.comparator === 'lt' || v.comparator === 'lte') {
      entry.comparator = v.comparator;
    }
    if (Object.keys(entry).length > 0) out[id] = entry;
    if (Object.keys(out).length >= 100) break;
  }
  return out;
}

function normalizeArchitecture(raw: unknown): ArchitectureSettings {
  const obj = (raw ?? {}) as Partial<ArchitectureSettings>;
  const cache = (obj.cache ?? {}) as Partial<ArchitectureSettings['cache']>;
  const providers = (obj.providers ?? {}) as Partial<ArchitectureSettings['providers']>;
  const review = (obj.semanticReview ?? {}) as Partial<ArchitectureSettings['semanticReview']>;
  const hook = (obj.hookContext ?? {}) as Partial<ArchitectureSettings['hookContext']>;
  const runtimeEvidence = (obj.runtimeEvidence ?? {}) as Partial<NonNullable<ArchitectureSettings['runtimeEvidence']>>;
  const autoIndex = (obj.autoIndex ?? {}) as Partial<NonNullable<ArchitectureSettings['autoIndex']>>;
  const d = DEFAULT_ARCHITECTURE_SETTINGS;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : d.enabled,
    cache: {
      location: cache.location === 'global' ? 'global' : 'project',
      analysisMaxBytes: normalizePositiveInt(cache.analysisMaxBytes, d.cache.analysisMaxBytes),
    },
    providers: {
      extraPaths: normalizeStringList(providers.extraPaths),
      extraPackages: normalizeStringList(providers.extraPackages),
      disabled: normalizeStringList(providers.disabled),
      devWatch: providers.devWatch === true,
      languageOverrides: normalizeLanguageOverrides(providers.languageOverrides),
    },
    semanticReview: {
      enabled: typeof review.enabled === 'boolean' ? review.enabled : d.semanticReview.enabled,
      sendSourceSnippets:
        typeof review.sendSourceSnippets === 'boolean'
          ? review.sendSourceSnippets
          : d.semanticReview.sendSourceSnippets,
      maxCharsPerFile: normalizePositiveInt(review.maxCharsPerFile, d.semanticReview.maxCharsPerFile),
      maxFilesPerRun: normalizePositiveInt(review.maxFilesPerRun, d.semanticReview.maxFilesPerRun),
      maxCharsPerRun: normalizePositiveInt(review.maxCharsPerRun, d.semanticReview.maxCharsPerRun),
      timeoutMs: normalizePositiveInt(review.timeoutMs, d.semanticReview.timeoutMs),
      maxRunsPerHour: normalizePositiveInt(review.maxRunsPerHour, d.semanticReview.maxRunsPerHour),
      cacheTtlMs: normalizePositiveInt(review.cacheTtlMs, d.semanticReview.cacheTtlMs),
      promptVersion:
        typeof review.promptVersion === 'string' && review.promptVersion.trim()
          ? review.promptVersion.trim()
          : d.semanticReview.promptVersion,
    },
    hookContext: {
      enabled: typeof hook.enabled === 'boolean' ? hook.enabled : d.hookContext.enabled,
      maxChars: normalizePositiveInt(hook.maxChars, d.hookContext.maxChars),
    },
    runtimeEvidence: {
      enabled:
        typeof runtimeEvidence.enabled === 'boolean' ? runtimeEvidence.enabled : d.runtimeEvidence!.enabled,
      maxEntries: normalizePositiveInt(runtimeEvidence.maxEntries, d.runtimeEvidence!.maxEntries),
    },
    autoIndex: {
      enabled: typeof autoIndex.enabled === 'boolean' ? autoIndex.enabled : d.autoIndex!.enabled,
      delayMs: normalizePositiveInt(autoIndex.delayMs, d.autoIndex!.delayMs),
    },
    healthThresholds: normalizeHealthThresholds(obj.healthThresholds),
  };
}

function normalizeArtifacts(raw: unknown): ArtifactsSettings {
  const obj = (raw ?? {}) as Partial<ArtifactsSettings>;
  if (!Array.isArray(obj.extensions)) return { extensions: [...DEFAULT_ARTIFACTS_SETTINGS.extensions] };
  const seen = new Set<string>();
  for (const item of obj.extensions) {
    if (typeof item !== 'string') continue;
    const ext = item.trim().toLowerCase().replace(/^\.+/, '');
    if (!/^[a-z0-9][a-z0-9+_-]{0,15}$/.test(ext)) continue;
    seen.add(ext);
    if (seen.size >= 30) break;
  }
  return { extensions: [...seen] };
}

export function normalizeMemoryPressure(raw: unknown): MemoryPressureSettings {
  const obj = (raw ?? {}) as Partial<MemoryPressureSettings>;
  const num = (v: unknown, min: number, max: number, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.min(max, Math.max(min, Math.round(v)))
      : fallback;
  const low = num(
    obj.lowAvailablePercent,
    1,
    90,
    DEFAULT_MEMORY_PRESSURE_SETTINGS.lowAvailablePercent,
  );
  let high = num(
    obj.highAvailablePercent,
    2,
    99,
    DEFAULT_MEMORY_PRESSURE_SETTINGS.highAvailablePercent,
  );
  if (high <= low) high = Math.min(99, low + 1);
  return {
    enabled:
      typeof obj.enabled === 'boolean'
        ? obj.enabled
        : DEFAULT_MEMORY_PRESSURE_SETTINGS.enabled,
    intervalMs: num(
      obj.intervalMs,
      5_000,
      600_000,
      DEFAULT_MEMORY_PRESSURE_SETTINGS.intervalMs,
    ),
    lowAvailablePercent: low,
    highAvailablePercent: high,
    minIdleMs: num(
      obj.minIdleMs,
      0,
      86_400_000,
      DEFAULT_MEMORY_PRESSURE_SETTINGS.minIdleMs,
    ),
    maxEvictPerRound: num(
      obj.maxEvictPerRound,
      1,
      50,
      DEFAULT_MEMORY_PRESSURE_SETTINGS.maxEvictPerRound,
    ),
    cooldownMs: num(
      obj.cooldownMs,
      0,
      3_600_000,
      DEFAULT_MEMORY_PRESSURE_SETTINGS.cooldownMs,
    ),
  };
}

export function mergeDefaults(raw: unknown): DaemonSettings {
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
    sessions: {
      idleDays,
      archiveDays,
      autoRevive,
      memoryPressure: normalizeMemoryPressure(sessions.memoryPressure),
    },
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
    architecture: normalizeArchitecture(obj.architecture),
    artifacts: normalizeArtifacts(obj.artifacts),
  };
}
