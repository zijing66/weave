export const DEFAULT_SESSION_IDLE_DAYS = 90;
export const DEFAULT_SESSION_ARCHIVE_DAYS = 5;
export const DEFAULT_MEMORY_PRESSURE_SETTINGS = {
  enabled: true,
  intervalMs: 30_000,
  lowAvailablePercent: 10,
  highAvailablePercent: 15,
  minIdleMs: 10 * 60_000,
  maxEvictPerRound: 1,
  cooldownMs: 60_000,
};

export type GlobalDirtySections =
  | 'processInject'
  | 'preview'
  | 'sessions'
  | 'pet'
  | 'federation'
  | 'ai'
  | 'export'
  | 'architecture'
  | 'artifacts';
