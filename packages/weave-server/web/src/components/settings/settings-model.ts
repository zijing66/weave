import type { DaemonSettings } from '@/lib/api';
import type { MessageKey } from '@/i18n/dict';
import type { NotifyPermission } from '@/lib/browser-notify';
import {
  Bell,
  Database,
  DatabaseBackup,
  Info,
  Server,
  Settings,
  type LucideIcon,
} from 'lucide-react';

/** api.ts 的 DaemonSettings mirror（外部批次维护）暂未含 events——本地扩展。 */
export type DaemonSettingsExt = Omit<DaemonSettings, 'events'> & {
  events?: { retentionDays: number };
};

/** 与 server DEFAULT_EVENT_RETENTION_DAYS 一致的展示兜底。 */
export const DEFAULT_RETENTION_DAYS = 90;

/** 字节可读形状（清理面的容量标注；与对话附件格的 sizeLabel 同口径）。 */
export function fmtBytes(bytes: number): string {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** 单件上传时刻（明细行；精确到分钟）。 */
export function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 权限未授的成因文案（tasks 字典的三态，与订阅手势同款）。 */
export const PUSH_PERMISSION_KEY: Record<Exclude<NotifyPermission, 'granted'>, MessageKey> = {
  denied: 'tasks.notifyDenied',
  unsupported: 'tasks.notifyUnsupported',
  insecure: 'tasks.notifyInsecure',
};

/** 系统设置分段（桌面端左栏导航 + 滚动跟随高亮的锚点清单）。 */
export const SECTIONS: Array<{ id: string; key: MessageKey; icon: LucideIcon }> = [
  { id: 'general', key: 'settings.sectionGeneral', icon: Settings },
  { id: 'service', key: 'settings.sectionService', icon: Server },
  { id: 'data', key: 'settings.sectionData', icon: Database },
  { id: 'backup', key: 'settings.backupTitle', icon: DatabaseBackup },
  { id: 'notify', key: 'settings.sectionNotify', icon: Bell },
];

/** 「关于」恒排最后；旧 daemon 不下发 version/repoUrl 时整段与导航项一起不出现。 */
export const ABOUT_SECTION: { id: string; key: MessageKey; icon: LucideIcon } = {
  id: 'about',
  key: 'settings.sectionAbout',
  icon: Info,
};
