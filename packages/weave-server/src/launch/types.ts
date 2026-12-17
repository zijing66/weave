import type { WeaveServerDeps } from '../daemon/server.js';

export type LaunchCoreDeps = Pick<
  WeaveServerDeps,
  'projects' | 'agentInstances' | 'runtimeSupervisor'
>;

export interface EntryInput {
  name?: unknown;
  command?: unknown;
  cwd?: unknown;
  env?: unknown;
  target?: unknown;
  autostart?: unknown;
  sandbox?: unknown;
  sandboxLimits?: unknown;
  previewUrl?: unknown;
}
