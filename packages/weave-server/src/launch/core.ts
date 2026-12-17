/**
 * launch 执行核（双门共用：token 面 /launch/* 与 dashboard 面 /projects/:id/launch/*
 * 都调这里；startSessionInProject 拆分先例）。projectId 只从门上解析，绝不收
 * body/query 里的 projectId；路径解析以库里 project.path 为准。
 */
export type { LaunchCoreDeps, EntryInput } from './types.js';
export { LaunchError } from './errors.js';
export {
  validateEntryInput,
  listEntries,
  createEntry,
  updateEntry,
  deleteEntry,
  liveInstancesOf,
  checkCwd,
} from './entries.js';
export { launchState, type LaunchStateEntry } from './state.js';
export { runEntry, stopInstance, sandboxParamsOf } from './runner.js';
export { sandboxCapabilities } from './sandbox.js';
