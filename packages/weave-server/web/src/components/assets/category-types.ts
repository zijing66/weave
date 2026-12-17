import type { Harness } from '@weavecode/core/harness';
import type { ToolScope } from '@weavecode/core/tool';
import type { MessageKey } from '@/i18n/dict';
import { HARNESS_ORDER } from '@/lib/harness-meta';

export type Mode = 'project' | 'global';

/**
 * 资源管理页的**视图**（不是类型 tab）：以插件包为准的主视图，与只读的文件视图。
 * 原「文件/技能/MCP/插件」四 tab 层已去掉——技能与 MCP 里不属任何包的（外置）并进
 * 主视图的「外部资源」折叠块，包内的随包启停（不在此露面）。
 */
export type ResourceView = 'packs' | 'files' | 'config';

/** 视图按钮表（顺序即展示顺序）。 */
export const VIEWS: { key: ResourceView; label: MessageKey }[] = [
  { key: 'config', label: 'assetView.config' },
  { key: 'packs', label: 'assetView.packs' },
  { key: 'files', label: 'assetView.files' },
];

/** 外置 = 不属于任何包的技能分组（包内的随包启停，由包行代表，不重复露面）。 */
export function externalGroups<T extends { pluginKey?: string }>(groups: readonly T[]): T[] {
  return groups.filter((group) => !group.pluginKey);
}

/** Harness-tool filter for the sections on the 资源管理 page. */
export type RuntimeTab = Harness | 'all';

/** 页签数组：每个 harness 一个 + 末尾「全部」。名表单点 = harness-meta。 */
export const RUNTIME_TABS: readonly RuntimeTab[] = [...HARNESS_ORDER, 'all'];

/** 摆放元数据（拍板 7-5/7-7）：视图 → 该视图可写的插件启用档。user 归全局
 *  配置区，project/local 归项目下方；新档位 = 加一行，视图与控件不写死。 */
export const GROUP_VIEW_SCOPES: Record<Mode, readonly ToolScope[]> = {
  global: ['user'],
  project: ['project', 'local'],
};
