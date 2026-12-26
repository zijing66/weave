/**
 * @weavecode/server — Weave daemon.
 *
 * Data layer, HTTP server, and hook ingestion are implemented across the
 * db/, repositories/, and daemon/ modules. This file re-exports the public
 * surface.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export { openDatabase } from './db/db.js';
export {
  getDataDir,
  getDbPath,
  getDaemonStatePath,
  getAuthPath,
  getInitialPasswordPath,
  getVisualizationsDir,
  getPluginsDir,
  getArchitectureProvidersDir,
  getArchitectureCacheDir,
  getArchitectureProjectCacheDir,
} from './db/paths.js';
export { ensureDataLayout, migrateDataLayout } from './db/layout.js';
export type { LayoutMigration } from './db/layout.js';

export { ProjectRepository } from './repositories/projects.js';
export type { ProjectRow, RegisterProjectInput } from './repositories/projects.js';

export { HookEventRepository } from './repositories/hook-events.js';
export type { HookEventInput, HookEventRow } from './repositories/hook-events.js';
export { SessionRepository } from './repositories/sessions.js';
export type { SessionRow } from './repositories/sessions.js';

export { LibraryRepository } from './repositories/libraries.js';
export type { LibraryRow } from './repositories/libraries.js';

export { DEFAULT_PORT, DAEMON_HOST, isPortFree, findFreePort } from './daemon/port.js';
export { readDaemonState, writeDaemonState, clearDaemonState } from './daemon/state.js';
export type { DaemonState } from './daemon/state.js';
export { generateToken } from './daemon/auth.js';
export { spawnOutsideJob } from './daemon/spawn-outside-job.js';

// Agent Runtime 域（B0/B1，docs/plan/agent-runtime-terminal-gateway.md）
export { RuntimeSupervisor } from './runtime/supervisor.js';
export { RuntimeHostClient } from './runtime/runtime-host-client.js';
export type { HostEventFrame } from './runtime/runtime-host-client.js';
export { AgentInstanceRepository } from './repositories/agent-instances.js';
export {
  RUNTIME_PROTOCOL_VERSION,
  runtimePipeName,
  runtimePipePath,
  AGENT_INSTANCE_STATUSES,
} from './runtime/protocol.js';
export type {
  AgentInstanceRecord,
  AgentInstanceStatus,
  ExecutionMode,
  HostInstanceSummary,
  InstanceSpawnPayload,
  TerminalOutputEvent,
  TerminalAttachRequest,
  InputLease,
} from './runtime/protocol.js';
export { reconcileInstances, isTerminalStatus } from './runtime/instance-registry.js';
export { mergedTerminalChannel } from './runtime/terminal-channel.js';
export { HeadlessTerminal } from './runtime/headless-terminal.js';
export { writeClientFrame } from './runtime/terminal/ws-frame.js';
export { createWeaveServer, weaveRequestHandler, DAEMON_VERSION } from './daemon/server.js';
export type { WeaveServerDeps } from './daemon/server.js';
export { accessUrls, lanIps, ensureDaemonCert, createDaemonServer, daemonCertsDir } from './daemon/tls.js';
export type { AccessUrl, DaemonCert } from './daemon/tls.js';
export {
  readDaemonSettings,
  writeDaemonSettings,
  setDaemonSettingsDb,
  terminalPresetsFor,
  resolveLocale,
  DEFAULT_DAEMON_SETTINGS,
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
} from './daemon/settings.js';
export type {
  DaemonSettings,
  TerminalSettings,
  TerminalPreset,
  TerminalPresetMeta,
  Locale,
  ArchitectureSettings,
} from './daemon/settings.js';
export {
  resolveTerminalLaunch,
  resolveExplorerLaunch,
  resolveRevealLaunch,
  openInExplorer,
  revealInExplorer,
  openInTerminal,
  runInTerminal,
  defaultProjectOpener,
} from './daemon/opener.js';
export type { ProjectOpener, TerminalLaunch } from './daemon/opener.js';
export { resolveStaticDir } from './daemon/static.js';
export { startDaemon } from './daemon/start.js';
export { registerProject, unregisterProject } from './registry.js';
export type { RegisterResult, UnregisterResult } from './registry.js';
export { probeBinVersion } from './daemon/project-harnesses.js';

// --- watch service (filesystem observation, in-memory cache only) ---
export { classifyAsset, normalizeRelPath } from './watch/classifier.js';
export { WatchCache } from './watch/cache.js';
export { WatchService } from './watch/watch-service.js';
export type { WatchServiceOptions } from './watch/watch-service.js';
export { SyncScheduler } from './watch/sync-scheduler.js';
export type { SyncSchedulerOptions } from './watch/sync-scheduler.js';
export type { AssetCategory, AssetEntry, AssetChangeKind, AssetChangeEvent } from './watch/types.js';

// --- hooks ingestion (agent hook normalization + persistence) ---
export { ClaudeCodeAdapter } from './hooks/adapter.js';
export type { HookAdapter } from './hooks/adapter.js';
export type { HookReport, NormalizedHookPayload } from './hooks/types.js';
// hook 文件化管道：inbox 消费（worker/测试）与注入计划镜像
export { drainInboxOnce, handleIngestedRecords } from './hooks/inbox-worker.js';
export type { InboxRecord, InboxDrainDeps } from './hooks/inbox-worker.js';
export { MirrorWriter, hooksRoot, hookShardId, appendOutbox } from './hooks/mirror.js';
export type { HookMirrorDoc, MirrorRule } from './hooks/mirror.js';

// --- install / uninstall (asset lifecycle on the filesystem) ---
export { scanLibrarySkills, scanLibraryMcp, scanLibraryFileAssets } from './install/scanner.js';
export type { SkillAsset, McpTemplate, FileAssetTemplate } from './install/scanner.js';
export {
  FILE_ASSET_SPECS,
  FILE_ASSET_CATEGORIES,
  fileAssetTargetDir,
  isFileAssetCategory,
} from './install/file-assets.js';
export type { FileAssetCategory, FileAssetSpec } from './install/file-assets.js';
export {
  installSkill,
  uninstallSkill,
  installFileAsset,
  uninstallFileAsset,
  installMcp,
  uninstallMcp,
  InstallConflictError,
  AssetNotFoundError,
} from './install/installer.js';
export type { McpServerConfig } from './install/installer.js';
export { readMcpServers, readMcpJson } from './install/installer.js';
export {
  codexConfigFile,
  readCodexMcpServers,
  writeCodexMcpServer,
  removeCodexMcpServer,
  codexMcpExists,
  readCodexMcpFromText,
  upsertCodexMcpInText,
  removeCodexMcpFromText,
  upsertCodexPluginEnabledInText,
  parseDottedKey,
  sectionHeaderKey,
  renderTomlHeader,
  renderTomlKey,
  renderTomlString,
  splitTomlSections,
  upsertTomlSection,
  removeTomlSection,
  parseSectionEntries,
  CodexTomlCorruptError,
} from '@weavecode/harness';
export type { TomlSection } from '@weavecode/harness';
export { buildLibraryIndex, findSkillSource, findFileAssetSource } from './install/library-index.js';
export type { SkillSource, LibraryIndex, FileAssetSource } from './install/library-index.js';
export { hashSkillDir, maxMtimeDir, hashMcpConfig, hashFile, FingerprintCache } from './install/fingerprint.js';
export type { FingerprintCacheEntry } from './install/fingerprint.js';
export { projectFileNamespaces, projectPackFiles } from './hooks/toolkit.js';
export {
  detectUpdates,
  detectSkillUpdates,
  detectFileAssetUpdates,
  detectProjectUpdateCounts,
} from './install/updates.js';
export type {
  SkillUpdate,
  McpUpdate,
  FileAssetUpdate,
  UpdateReport,
  ProjectUpdateSummary,
} from './install/updates.js';
export { detectPluginTemplateUpdates } from './install/plugin-templates.js';
export type { PluginTemplateUpdate, PluginTemplateCategory } from './install/plugin-templates.js';
export {
  readProjectFile,
  resolveProjectFile,
  PathEscapeError,
  FileTooLargeError,
} from './install/reader.js';
export type { ProjectFile } from './install/reader.js';
export {
  readGlobalClaudeJson,
  readGlobalMcpServers,
  writeGlobalMcpServer,
  removeGlobalMcpServer,
  ClaudeJsonCorruptError,
  globalPersonalSkillRoots,
} from './install/global-config.js';
export {
  readGlobalSkills,
  installGlobalSkill,
  uninstallGlobalSkill,
  resolveGlobalSkillDir,
  listGlobalSkillFiles,
  readGlobalSkillFile,
  skillSourceHarness,
} from './install/global-skills.js';
export type {
  GlobalSkillSource,
  GlobalSkillEntry,
  GlobalSkillGroup,
} from './install/global-skills.js';
export { readMcpEnableMap, setMcpEnableState } from './install/settings-mcp.js';
export type { McpEnableState, McpEnableMap } from './install/settings-mcp.js';
export { mcpOverrideOf, resolveMcpEffective, setMcpEnableOverride } from './install/settings-mcp.js';
export { readMcpRows } from './install/mcp-rows.js';
export type { McpToolRow } from './install/mcp-rows.js';
export { readPluginRows } from './install/plugin-rows.js';
export type { PluginToolRow } from './install/plugin-rows.js';
export { installPluginPack } from './install/plugin-install.js';
export {
  readProjectConfig,
  writeProjectConfig,
  markSynced,
  DEFAULT_PROJECT_CONFIG,
} from './install/project-config.js';
export type { ProjectConfig } from './install/project-config.js';
export { applyUpdate, syncAll, refreshStatusline } from './install/apply-update.js';
export type { ApplyUpdateInput } from './install/apply-update.js';

// --- statusline management (ccstatusline-style config + script generation) ---
export {
  DEFAULT_STATUSLINE_CONFIG,
  POWERLINE_DEFAULT_GLYPHS,
  SEGMENT_ORDER,
  LEGACY_IDENTITY_LINE,
  LEGACY_METRICS_LINE,
  NAMED_COLORS,
  SEGMENT_TOKENS,
  SEGMENT_DEFAULT_FORMAT,
  CONTEXT_STYLE_FORMAT,
  PLAIN_STATUSLINE_CONFIG,
} from './statusline/config.js';
export type {
  StatuslineConfig,
  StatuslinePowerline,
  StatuslineSegment,
  StatuslineColor,
  StatuslineNamedColor,
  StatuslineBar,
  SegmentKey,
} from './statusline/config.js';
export { WEAVE_VERSION } from './version.js';
export { generateStatuslineScript, statuslineCacheDir } from './statusline/generator.js';
export { StatuslineCacheSweeper, startStatuslineCacheSweeper } from './statusline/cache-sweeper.js';
export {
  readStatuslineConfig,
  writeStatuslineConfig,
  readGlobalStatuslineConfig,
  writeGlobalStatuslineConfig,
  applyStatuslineConfig,
  ensureSettingsStatusLine,
  readStatuslineScript,
  statuslineScriptRelPath,
} from './statusline/manager.js';

/**
 * Absolute path of the standalone daemon entry, resolved beside this module:
 * the compiled `entry.js` when running from dist (production), the TS source
 * under the `development` condition. Only the TS form needs tsx to spawn —
 * published bundles carry no tsx.
 */
export function resolveDaemonEntry(): { path: string; isTs: boolean } {
  const js = fileURLToPath(new URL('./daemon/entry.js', import.meta.url));
  if (existsSync(js)) return { path: js, isTs: false };
  const ts = fileURLToPath(new URL('./daemon/entry.ts', import.meta.url));
  return { path: ts, isTs: true };
}

// 插件分发通道（A3）：供 dashboard / REST 层调用（install/uninstall/export/search）。
export {
  installPlugin,
  uninstallPlugin,
  exportPlugin,
  searchPlugins,
  globalPluginRoot,
  isGitSource,
} from './hooks/plugin-installer.js';
export type { InstallResult, PluginIndexEntry } from './hooks/plugin-installer.js';

// RPG 域（RPG-1）：角色 provisioning / 剧本模板（渲染 = 协调者侧纯函数）/ 角色插件 manifest。
export {
  RpgRoleRepository,
  RpgGrowthRepository,
  HEXAGON_DIMS,
  ARCHETYPE_BASELINES,
  archetypeBaseline,
} from './rpg/roles.js';
export type { RpgRoleRow, Hexagon, HexagonDim } from './rpg/roles.js';
export {
  parsePlaybookYaml,
  readPlaybookFile,
  graphsOf,
  renderPlaybook,
  PLAYBOOK_KINDS,
} from './rpg/playbook.js';
export type {
  PlaybookFile,
  PlaybookBindings,
  RenderedOrchestration,
} from './rpg/playbook.js';
export { provisionRole, provisionRoleFromTemplate, scaffoldCoordinator, COORDINATOR_DIRS } from './rpg/provisioning.js';
export type { ProvisionRoleResult } from './rpg/provisioning.js';
export { BUILTIN_ROLE_TEMPLATES, COORDINATOR_PERSONA } from './install/role-manifests.js';
export type { BuiltinRoleTemplate } from './install/role-manifests.js';
export { readRoleManifest, readRolePlugin, readPersonaFile, ROLE_MANIFEST_KEY } from './rpg/role-plugin.js';
export { RoleManifestSchema } from './rpg/role-plugin.js';
export type { RoleManifest } from './rpg/role-plugin.js';
export { handleRpgRoutes } from './rpg/routes.js';
export {
  runBaseline,
  renderBaselineMarkdown,
  writeBaselineProposals,
  MAX_BASELINE_FILE_BYTES,
} from './daemon/architecture/baseline/index.js';
export type { BaselineOptions, WriteProposalsResult } from './daemon/architecture/baseline/index.js';
export { ArchitectureService, ArchitectureError } from './daemon/architecture/service.js';
export { KnowledgeService } from './daemon/architecture/knowledge/knowledge-service.js';
export {
  discoverProviders,
  resetDiscoveryCache,
  providerInstallPrefixDisplay,
} from './daemon/architecture/providers/discovery.js';
export {
  readProviderLeases,
  writeProviderLeases,
  pruneProviderLeases,
  recordProviderLease,
  clearProviderLease,
} from './daemon/architecture/providers/lease-ledger.js';
export { validateProviderPackage } from './daemon/architecture/providers/manifest.js';
export {
  installManagedTool,
  uninstallManagedTool,
  resolveManagedToolBin,
  readManagedToolLedger,
  managedToolPlatformKey,
  validateManagedDeclaration,
} from './daemon/architecture/providers/managed-tools.js';
export type { ProviderDiagnostic } from '@weavecode/core';
export { DEFAULT_ARCHITECTURE_SETTINGS } from './daemon/settings/schema.js';
export { LspClient, pathToFileUri } from './daemon/architecture/providers/lsp-adapter.js';
export { buildArchitectureMap } from './daemon/architecture/health/map.js';
