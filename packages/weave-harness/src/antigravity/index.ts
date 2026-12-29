import type { HarnessDriver } from '../driver.js';
import { ANTIGRAVITY_ASSETS } from './assets.js';
import { ANTIGRAVITY_CAPTURE } from './capture.js';
import { ANTIGRAVITY_CONFIG } from './config.js';
import { ANTIGRAVITY_DETECTOR } from './detect.js';
import { ANTIGRAVITY_EVENT_SOURCE } from './event-source.js';
import { ANTIGRAVITY_LIVENESS } from './liveness.js';
import { ANTIGRAVITY_COMMANDS } from './commands.js';
import { ANTIGRAVITY_LOG_SOURCE, ANTIGRAVITY_TRANSCRIPT_PROBE } from './rollout.js';
import { ANTIGRAVITY_MESSAGING } from './messaging.js';
import { ANTIGRAVITY_MEMORY } from './memory.js';
import { ANTIGRAVITY_NARRATION } from './narration.js';
import { ANTIGRAVITY_ACTIVITY } from './activity.js';
import { ANTIGRAVITY_AUTH_PROBE } from './auth.js';
import { ANTIGRAVITY_RESUME } from './resume.js';
import { ANTIGRAVITY_STATUSLINE } from './statusline.js';
import { ANTIGRAVITY_TOOL_PREVIEW } from './tool-preview.js';
import { ANTIGRAVITY_ARTIFACTS } from './artifacts.js';

export { ANTIGRAVITY_DETECTOR } from './detect.js';
export { ANTIGRAVITY_RESUME } from './resume.js';
export {
  ANTIGRAVITY_LIVENESS,
  agyLivenessById,
  agyPresenceLockDir,
  AGY_LOCK_GRACE_MS,
  agyBrainDirOf,
  agyTranscriptMtimeOf,
} from './liveness.js';
export { ANTIGRAVITY_EVENT_SOURCE, AgyEventSource, stripUserRequest, agyEffortOfModelName } from './event-source.js';
export { ANTIGRAVITY_LOG_SOURCE, AgyLogSource, ANTIGRAVITY_TRANSCRIPT_PROBE } from './rollout.js';
export { ANTIGRAVITY_NARRATION, narrationOfLine } from './narration.js';
export { ANTIGRAVITY_ACTIVITY } from './activity.js';
export { ANTIGRAVITY_COMMANDS } from './commands.js';
export {
  ANTIGRAVITY_CAPTURE,
  AGY_HOOK_EVENTS,
  AGY_HOOK_HANDLER_MARKER,
} from './capture.js';
export { ANTIGRAVITY_MESSAGING } from './messaging.js';
export { ANTIGRAVITY_MEMORY } from './memory.js';
export { ANTIGRAVITY_AUTH_PROBE, agyAuthStateOf, type AgyAuthState } from './auth.js';
export { ANTIGRAVITY_CONFIG } from './config.js';
export { ANTIGRAVITY_ASSETS } from './assets.js';
export { ANTIGRAVITY_STATUSLINE } from './statusline.js';
export { ANTIGRAVITY_TOOL_PREVIEW } from './tool-preview.js';
export { ANTIGRAVITY_ARTIFACTS } from './artifacts.js';
export { agyHome, agySharedConfigDir } from './home.js';

/**
 * Antigravity CLI 接入模块的驱动：resume（headless `-r <id> --output-format=json
 * -p=''`）、detect（`.agents/` marker）、events + capture（agy hooks nested 形装
 * `~/.gemini/config/hooks.json`）、logs（transcript 兜底）、liveness（查无登记 =
 * 未知，不误判死）、messaging（显式不支持面 + headless 通道）、narration
 * （PLANNER_RESPONSE 行 + lineParser）、statusline（settings.json statusLine 键，
 * claude 渲染器平移复用）、memorySink（AGENTS.md 认领区块，与 codex 同文法）。
 * liveness = presence 锁独占探针（codex 同构，宽限三态）。
 * activity = 子 agent 文件面（invoke_subagent 出生回执扫 + 子转录增量读；
 * tasks/shell/crons 等四类如事实缺——2026-12-08 活体取证定案）。
 * init 槽不在此（由 cli init/wiring 携带）。
 */
export const ANTIGRAVITY_DRIVER: HarnessDriver = {
  id: 'antigravity',
  displayName: 'Antigravity',
  capabilities: [
    'detect',
    'resume',
    'events',
    'capture',
    'logs',
    'messaging',
    'liveness',
    'config',
    'narration',
    'commands',
    'statusline',
    'activity',
    'assets',
  ],
  detect: ANTIGRAVITY_DETECTOR,
  resume: ANTIGRAVITY_RESUME,
  events: ANTIGRAVITY_EVENT_SOURCE,
  capture: ANTIGRAVITY_CAPTURE,
  logs: ANTIGRAVITY_LOG_SOURCE,
  messaging: ANTIGRAVITY_MESSAGING,
  liveness: ANTIGRAVITY_LIVENESS,
  config: ANTIGRAVITY_CONFIG,
  narration: ANTIGRAVITY_NARRATION,
  commands: ANTIGRAVITY_COMMANDS,
  statusline: ANTIGRAVITY_STATUSLINE,
  activity: ANTIGRAVITY_ACTIVITY,
  memorySink: ANTIGRAVITY_MEMORY,
  authProbe: ANTIGRAVITY_AUTH_PROBE,
  transcriptProbe: ANTIGRAVITY_TRANSCRIPT_PROBE,
  assets: ANTIGRAVITY_ASSETS,
  toolPreview: ANTIGRAVITY_TOOL_PREVIEW,
  artifacts: ANTIGRAVITY_ARTIFACTS,
};
