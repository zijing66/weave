import type { HarnessDriver } from '../driver.js';
import { CLAUDE_ASSETS } from './assets.js';
import { CLAUDE_CAPTURE } from './capture.js';
import { CLAUDE_EVENT_SOURCE } from './event-source.js';
import { CLAUDE_MESSAGING } from './messaging.js';
import { CLAUDE_PLUGINS } from './plugins.js';
import { CLAUDE_PLUGIN_STATE } from './plugin-state.js';
import { CLAUDE_BLOCKING_PROMPT as CLAUDE_QUESTIONS } from './questions.js';
import { CLAUDE_RESUME } from './resume.js';
import { CLAUDE_DETECTOR } from './detect.js';
import { CLAUDE_STATUSLINE } from './statusline/surface.js';
import { CLAUDE_CONFIG, CLAUDE_PROVISION } from './config.js';
import { CLAUDE_AUTH_PROBE } from './auth.js';
import { CLAUDE_EDITS } from './edits.js';
import { CLAUDE_IMAGES } from './images.js';
import { CLAUDE_PROMPT_ORIGINS } from './prompt-origins.js';
import { CLAUDE_NARRATION } from './narration.js';
import { CLAUDE_COMMANDS } from './commands.js';
import { CLAUDE_LIVENESS } from './liveness.js';
import { CLAUDE_TITLES } from './titles.js';
import { CLAUDE_MEMORY } from './memory.js';
import { CLAUDE_REWIND } from './rewind.js';
import { CLAUDE_ACTIVITY } from './activity.js';
import { CLAUDE_USAGE } from './usage.js';
import { CLAUDE_WIDGETS } from './widgets.js';
import { CLAUDE_RECAP } from './recap.js';
import { CLAUDE_TRANSCRIPT_PROBE } from './transcript.js';
import { CLAUDE_TRANSCRIPT_PROJECTOR } from './transcript-projector.js';
import { CLAUDE_TOOL_PREVIEW } from './tool-preview.js';
import { CLAUDE_ARTIFACTS } from './artifacts.js';

export { ClaudeEventSource, CLAUDE_EVENT_SOURCE, frameFacts, expandPayloadRefs } from './event-source.js';
export type { ClaudeFrameFacts, FramePayloadLike, BackgroundTaskFact, SessionCronFact } from './event-source.js';
export { CLAUDE_ASSETS, ClaudeJsonCorruptError, readClaudeJson } from './assets.js';
export { CLAUDE_PLUGINS, createClaudePluginSurface, detectClaudeVersion, WEAVE_MARKETPLACE } from './plugins.js';
export type { PluginExecutor, PluginExecResult } from './plugins.js';
export { CLAUDE_PLUGIN_STATE } from './plugin-state.js';
export { CLAUDE_RESUME, CLAUDE_MIN_HOST_VERSION } from './resume.js';
export { CLAUDE_DETECTOR } from './detect.js';
export { CLAUDE_MESSAGING, sessionHandoffOf } from './messaging.js';
export { CLAUDE_BLOCKING_PROMPT } from './questions.js';
export { CLAUDE_PROMPT_RELAY } from './prompt.js';
export { CLAUDE_PROMPT_INBOX } from './prompt-inbox.js';
export { CLAUDE_SIDE_QUESTION } from './side-question.js';
export {
  CLAUDE_TRANSCRIPT_PROBE,
  interruptMarkerAt,
  interruptMarkerEndsTail,
  currentModelAt,
  currentModeAt,
  currentEffortAt,
  lastAssistantOutputAt,
  type EffortFact,
  currentContextTokensAt,
  preQuestionTextAt,
} from './transcript.js';
export { CLAUDE_EDITS } from './edits.js';
export { CLAUDE_IMAGES } from './images.js';
export { CLAUDE_PROMPT_ORIGINS } from './prompt-origins.js';
export { CLAUDE_NARRATION, turnAwareParser } from './narration.js';
export { CLAUDE_USAGE } from './usage.js';
export { CLAUDE_WIDGETS, splitMcpToolName } from './widgets.js';
export { CLAUDE_RECAP, recapOfLine, recapOfEntry } from './recap.js';
export { CLAUDE_REWIND, stepRewind, type RewindState } from './rewind.js';
export { CLAUDE_TRANSCRIPT_PROJECTOR, ClaudeTranscriptProjector } from './transcript-projector.js';
export { CLAUDE_TOOL_PREVIEW } from './tool-preview.js';
export { CLAUDE_ARTIFACTS } from './artifacts.js';
export {
  CLAUDE_REWIND_PICKER,
  parseRewindList,
  parseRewindOptions,
  isRewindConfirm,
  rewindConfirmPrompt,
  pendingInputOf,
  rewindBusyOf,
  rewindEmptyOf,
} from './rewind-ui.js';
export { CLAUDE_COMMANDS, commandExecutions } from './commands.js';
export { cachedInitProbe, probeInit, seedInitProbe, onInitProbePersisted, type InitProbe } from './init-probe.js';
export { CLAUDE_TITLES, claudeSessionTitleOf } from './titles.js';
export { CLAUDE_MEMORY } from './memory.js';
export {
  CLAUDE_LIVENESS,
  claudeLivenessById,
  claudeLiveInstances,
  parseClaudeSessionReg,
  setClaudeProcStartProbeForTest,
  setClaudeProcStartSnapshotForTest,
  pidAlive,
  pidAliveOf,
  CLAUDE_REG_GRACE_MS,
  LivenessMap,
  type ClaudeSessionReg,
} from './liveness.js';
export { modelAliasTargets, aliasOfModel, bareModelName, defaultModelOf, startedModelOf, switchedModelOf, effortLevelOf, permissionModeOf, type ModelAliasTarget, type ModelSwitchFact } from './model-aliases.js';
export { resolveClaudePeer } from './peers.js';
export {
  CLAUDE_CAPTURE,
  generateHookHandler,
  captureHookGroup,
  sweepWeaveHookEvents,
  groupIsWeave,
  captureGroupsPresent,
  readUserCapture,
  installUserCapture,
  uninstallUserCapture,
  stripProjectCapture,
  HOOK_HANDLER_MARKER,
} from './capture.js';
export {
  generateSettingsJson,
  mergeSettingsJson,
  stripWeaveSettings,
  statusLineIsWeave,
  type SettingsGeneratorInput,
} from './settings-gen.js';
export { mergeMcpJson, stripWeaveMcp } from './mcp-gen.js';
export { generateAutoMemoryHook } from './helpers-gen.js';
export { CLAUDE_STATUSLINE } from './statusline/surface.js';
export { CLAUDE_CONFIG, CLAUDE_PROVISION, ensureTrustAccepted as ensureClaudeTrustAccepted } from './config.js';
export {
  generateStatuslineScript,
  type GenerateStatuslineOptions,
} from './statusline/generator.js';
export * from './statusline/config.js';

/**
 * Claude 接入模块的驱动：批 4a 补 assets、批 4b 补 events/resume、批 5 补
 * detect、批 3 补 plugins、P2 补 pluginState、session-orchestration 批 1 补
 * messaging、阻塞式问答补 questions、tool-object-model §6-2 补 capture、
 * 配置面补 config、会话改动汇总补 edits、入站图采集补 images——
 * init 槽不在此（init 实现半球留 cli，由 init/wiring 携带）。
 */
export const CLAUDE_DRIVER: HarnessDriver = {
  id: 'claude',
  displayName: 'Claude Code',
  capabilities: [
    'assets',
    'events',
    'resume',
    'detect',
    'plugins',
    'pluginState',
    'messaging',
    'questions',
    'capture',
    'statusline',
    'config',
    'edits',
    'images',
    'promptOrigins',
    'narration',
    'commands',
    'provision',
    'liveness',
    'rewind',
    'activity',
    'usage',
    'widgets',
    'recap',
  ],
  assets: CLAUDE_ASSETS,
  events: CLAUDE_EVENT_SOURCE,
  resume: CLAUDE_RESUME,
  detect: CLAUDE_DETECTOR,
  plugins: CLAUDE_PLUGINS,
  pluginState: CLAUDE_PLUGIN_STATE,
  messaging: CLAUDE_MESSAGING,
  questions: CLAUDE_QUESTIONS,
  capture: CLAUDE_CAPTURE,
  statusline: CLAUDE_STATUSLINE,
  config: CLAUDE_CONFIG,
  authProbe: CLAUDE_AUTH_PROBE,
  transcriptProbe: CLAUDE_TRANSCRIPT_PROBE,
  transcriptProjector: CLAUDE_TRANSCRIPT_PROJECTOR,
  toolPreview: CLAUDE_TOOL_PREVIEW,
  artifacts: CLAUDE_ARTIFACTS,
  edits: CLAUDE_EDITS,
  images: CLAUDE_IMAGES,
  promptOrigins: CLAUDE_PROMPT_ORIGINS,
  narration: CLAUDE_NARRATION,
  commands: CLAUDE_COMMANDS,
  provision: CLAUDE_PROVISION,
  liveness: CLAUDE_LIVENESS,
  rewind: CLAUDE_REWIND,
  activity: CLAUDE_ACTIVITY,
  usage: CLAUDE_USAGE,
  widgets: CLAUDE_WIDGETS,
  recap: CLAUDE_RECAP,
  titles: CLAUDE_TITLES,
  memorySink: CLAUDE_MEMORY,
};
