import type { ConfigFileId } from '@/lib/api';
import type { MessageKey } from '@/i18n/dict';

export const FILE_LABEL: Record<ConfigFileId, MessageKey> = {
  user: 'cfg.file.user',
  project: 'cfg.file.project',
  projectLocal: 'cfg.file.projectLocal',
  global: 'cfg.file.global',
};
