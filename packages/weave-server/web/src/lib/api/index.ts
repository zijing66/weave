/**
 * Daemon API client. All routes are prefixed with /api — in dev the Vite proxy
 * strips /api and forwards to the daemon; in production the daemon strips /api
 * itself and statically hosts the SPA for everything else.
 *
 * 按域拆分：类型与方法各归各的域文件（lib/api/<域>.ts），此处合回单个 `api`
 * 对象并 re-export 全部类型——调用方 `@/lib/api` 单入口不变。
 */

import { projectApi } from './projects';
import { hooksApi } from './hooks';
import { sessionApi } from './sessions';
import { messageApi } from './messages';
import { orchestrationApi } from './orchestration';
import { uploadApi } from './uploads';
import { marketApi } from './market';
import { installApi } from './install';
import { updatesApi } from './updates';
import { statuslineApi } from './statusline-api';
import { configApi } from './config';
import { settingsApi } from './settings';
import { searchApi } from './search';
import { visualizationApi } from './visualizations';
import { widgetApi } from './widgets';
import { petApi } from './pets';
import { clipboardTransferApi } from './clipboard-transfer';
import { notifyApi } from './notify';
import { shareApi } from './shares';
import { extensionApi } from './extensions';
import { rpgApi } from './rpg';
import { federationApi } from './federation';
import { launchApi } from './launch-api';
import { artifactsApi } from './artifacts';
import { architectureApi } from './architecture';
import { refreshDashboard, eventsUrl, runtimeHostAction, runtimeHostStatus } from './client';
import { systemLogsApi } from './system-logs';

export const api = {
  ...projectApi,
  ...hooksApi,
  ...sessionApi,
  ...messageApi,
  ...orchestrationApi,
  ...uploadApi,
  ...marketApi,
  ...installApi,
  ...updatesApi,
  ...statuslineApi,
  ...configApi,
  ...settingsApi,
  ...searchApi,
  ...visualizationApi,
  ...widgetApi,
  ...petApi,
  ...clipboardTransferApi,
  ...notifyApi,
  ...shareApi,
  ...extensionApi,
  ...rpgApi,
  ...federationApi,
  ...architectureApi,
  ...launchApi,
  ...artifactsApi,
  ...systemLogsApi(),
  refreshDashboard,
  eventsUrl,
  runtimeHostAction,
  runtimeHostStatus,
};

export { API_BASE, ApiError } from './client';
export type { AssetAgent, AssetEntry, AssetChangeEvent } from './assets';
export type {
  HookEventRow,
  HookRuleSource,
  HookRuleFilter,
  HandlerConfig,
  HookRule,
  HookPlugin,
  ToolkitPack,
  ToolkitListResult,
  ToolkitToggleResult,
  HookRuleInput,
  HookDispatchStatus,
  HookDispatchMode,
  HookDispatch,
} from './hooks';
export {
  hookSourceHarness,
  hookEventsOf,
  injectableEventsOf,
} from './hooks';
export type {
  SessionRow,
  SessionListResult,
  GitStatusCounts,
  SessionGitSummary,
  SessionGitStatus,
  HarnessCommandRow,
  CommandInputModeRow,
  CommandExecutionRow,
  ConversationTimelineItem,
  SessionConversationPage,
  SessionPlan,
  SessionEditHunk,
  SessionEdits,
  SessionUsageTurn,
  SessionUsage,
  RecognizedRef,
  SessionContextProjectView,
  SessionProjectContextView,
  SideQuestionRow,
  ActivityAgentRow,
  ActivityTaskRow,
  ActivityShellRow,
  ActivityMonitorRow,
  ActivityCronRow,
  ActivityBackgroundSessionRow,
  ActivityWorkflowPhase,
  ActivityWorkflowRow,
  ActivityMessageRow,
  ActivityMessageThread,
  SessionActivity,
  ActivityTranscriptSeg,
} from './sessions';
export type {
  SessionMessageRow,
  NarrationPageResponse,
  SessionRecap,
  MessagingCapability,
  PromptLimits,
  WatchOn,
  SessionWatchRow,
  PendingQuestionOption,
  PendingQuestion,
  AnswerPick,
  PendingQuestionEntry,
} from './messages';
export type { ProjectFileEntry, ProjectFileListing } from './projects';
export type {
  ArchitectureCheckResponse,
  ArchitectureCompositionNode,
  ArchitectureCompositionResponse,
  ArchitectureDependenciesResponse,
  ArchitectureException,
  ArchitectureIndexStats,
  ArchitectureModule,
  ArchitectureOverviewResponse,
  ArchitectureProposal,
  ArchitectureProviderDiagnostic,
  ArchitectureManagedToolInfo,
  ArchitectureProvidersResponse,
  ArchitectureReviewItem,
  ArchitectureRule,
  ArchitectureStatusResponse,
  ArchitectureHealthMetric,
  ArchitectureHealthResponse,
  ArchitectureAuditOutcomes,
  ArchitectureEvidenceItem,
  ArchitectureEvidenceResponse,
  ArchitectureRuntimeEvidenceProposal,
  ArchitectureRuntimeEvidenceProposalList,
  ArchitectureRuntimeEvidenceProposalResponse,
  ArchitectureMapResponse,
  ArchitectureGraphNode,
  ArchitectureGraphEdge,
  ArchitectureActivityPayload,
  ArchitectureGraphBootstrapResponse,
  ArchitectureGraphExpandResponse,
  ArchitectureGraphPatchResponse,
  ArchitectureSymbolSearchItem,
  ArchitectureSymbolSearchResponse,
  ArchitectureMergePreview,
  ArchitectureSemanticJob,
  ArchitectureWorkspace,
  ArchitectureWorkspaceCompare,
  ArchitectureWorkspaceDetail,
} from './architecture';
export type {
  OrchestrationEdge,
  OrchestrationNodeKind,
  OrchestrationNode,
  OrchestrationTrigger,
  OrchestrationRunStatus,
  OrchestrationRow,
  OrchestrationRunEvent,
  OrchestrationRunState,
  OrchestrationRunRow,
  OrchestrationInput,
} from './orchestration';
export type { UploadFile, SessionUploadsResult, UploadsOverview } from './uploads';
export type { VisualizationStats } from './visualizations';
export type {
  LibraryRow,
  MarketUpdateStatus,
  MarketUpdateCheck,
  MarketItem,
  BrowseRoot,
  BrowseChild,
  SkillAsset,
  McpTemplate,
  FileAssetTemplate,
  MarketPluginAsset,
} from './market';
export type {
  FileAssetCategory,
  InstallBody,
  AssetScope,
  InstallCategory,
  CategoryCapability,
  StatuslineCapability,
  HarnessDescriptor,
  StatuslineVocabulary,
  InstallCapabilities,
  McpStdioConfig,
  McpHttpConfig,
  McpServerConfig,
  McpTestResult,
  McpRow,
  ProjectFile,
  InstallationKind,
  InstallationRow,
  McpSharedRow,
  McpSharedResponse,
} from './install';
export { FILE_ASSET_CATEGORIES } from './install';
export type {
  SkillUpdate,
  FileAssetUpdate,
  McpUpdate,
  PluginTemplateUpdate,
  InitFileUpdate,
  UpdateReport,
  ProjectUpdateSummary,
  GlobalSkillSource,
  GlobalSkillEntry,
  GlobalSkillGroup,
  PluginRow,
  PluginRuntime,
} from './updates';
export { skillSourceRuntime } from './updates';
export type {
  StatuslineNamedColor,
  StatuslineColor,
  SegmentKey,
  StatuslineSegment,
  StatuslineBar,
  StatuslineAlign,
  StatuslineSource,
  StatuslineConfig,
  StatuslinePowerline,
} from './statusline';
export type {
  ConfigFileId,
  ConfigKeySpec,
  ConfigFieldSpec,
  ConfigEnvVarSpec,
  ConfigCatalogResponse,
  ConfigProfileMeta,
  ConfigView,
  ConfigUpdate,
  ConfigModelOption,
  ConfigModelsResponse,
  ConfigPreviewResponse,
  ConfigCompareResponse,
  SetupStep,
  SetupStepsResponse,
  HarnessInstallLatest,
  HarnessInstallResult,
  GatewayApplyResponse,
  GatewayEntryRow,
  GatewayModelRow,
  GatewayPreviewResponse,
  GatewayStoreResponse,
} from './config';
export type {
  ProjectConfig,
  TerminalPreset,
  TerminalSettings,
  Locale,
  DaemonSettings,
  ArchitectureSettings,
  HtmlExportProfile,
  HtmlExportSettings,
  TerminalPresetMeta,
  WebShellChoice,
  AccessUrl,
  DaemonSettingsBundle,
  CaptureRow,
  BackupSettings,
  BackupProgress,
  BackupStatus,
  BackupPackage,
  BackupStatusBundle,
  BackupResult,
  ProcessInjectSettings,
  ProcessInjectRule,
  ProcessInjectMatch,
  ProcessInjectAction,
  MemoryPressureSettings,
} from './settings';
export type { SearchSessionHit, SearchMessageHit, SearchFileHit, SearchContentHit, SearchGroup, SearchPageMeta, SearchGroupResponse, SearchResult, MessageContextResult } from './search';
export type { VisualizationFragment } from './visualizations';
export type { WidgetDisplayMode, WidgetRef, WidgetBinding, WidgetCallRow, SessionWidgets, WidgetFragment, WidgetDownloadFile } from './widgets';
export type { PetRow } from './pets';
export type {
  NotifyChannelKind,
  NotifyChannelConfig,
  NotifyChannelRow,
  NotifyChannelInput,
  NotifySendResult,
  NotifyEmailInput,
  NotifyChannelSelection,
  NotifyTargets,
  NotifySelection,
} from './notify';
export { notifyApi, NOTIFY_GUIDE_URL } from './notify';
export type { ProjectHarness, ProjectRow, TerminalTarget, TerminalPane, AgentInstanceRow, SessionTerminal, HarnessCheck, ProjectStorage, ProjectStorageResult, MoveProgress, MoveStatus } from './projects';
export type { LaunchEntryRow, LaunchStateEntry, SandboxCapabilities, PreviewCandidate } from './launch-api';
export type { ShareRow, ShareCreateResult, ShareDanmakuRow } from './shares';
export type { Harness } from '@weavecode/core/harness';
export type {
  ExtensionEndpointKind,
  ExtensionPoint,
  ExtensionEndpoint,
  ExtensionStage,
  ExtensionBindingRow,
  ExtensionExecutionRow,
  ExtensionBindingInput,
  ExtensionHarnessCapability,
} from './extensions';
export type {
  RpgHexagon,
  RpgRoleView,
  RpgGrowthRow,
  RpgHexagonView,
  CultivateResultView,
  RpgProgressView,
  RpgBoardRow,
  RpgHouseView,
  RpgHouseMemberView,
  RpgCropView,
  RpgRoutingDecisionView,
  RpgRoutingStatsView,
  RpgExpeditionView,
  RpgGoalView,
  RoutingProfileVersionView,
  HandbookEntryView,
  RpgLadderRowView,
} from './rpg';
export type { PeerRow, DiscoveredPeer, PairingOfferResult, RpgInvitationView, PeerSessionsView } from './federation';
export type { ClipboardTransferStatus, TransferProgress, ReceivedFileInfo } from './clipboard-transfer';
export type { SessionArtifact, SessionArtifactEvent, SessionArtifactsResult, SessionArtifactDetail } from './artifacts';
export type {
  SystemLogEntry,
  SystemLogHourBucket,
  SystemLogQueryResult,
  SystemLogLevel,
  SystemLogCategory,
  SystemLogWindow,
} from './system-logs';
