export const DEFAULT_SESSION_IDLE_DAYS = 90;
export const DEFAULT_SESSION_ARCHIVE_DAYS = 5;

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
