import type {
  AssetAgent,
  AssetEntry,
  AssetScope,
  GlobalSkillSource,
  PluginRuntime,
} from '@/lib/api';
import type { EnableOverride, ToolScope } from '@weavecode/core/tool';

export interface SkillRow {
  name: string;
  /** Which scope the row belongs to (project or global mode). */
  scope: AssetScope;
  /** The skill's files inside its directory (empty for global-scope rows). */
  files: AssetEntry[];
  /** Origin source for global skills (drives preview file fetch). */
  source?: GlobalSkillSource;
  /** `plugin@marketplace` for plugin-sourced global skills. */
  pluginKey?: string;
  /** Harness surface the skill is installed on. */
  harness: AssetAgent;
  /** 装面形态（服务端 lstat 判定，仅陈述事实）。 */
  form?: 'link' | 'copy';
  /** SKILL.md frontmatter description（缺/坏 → 缺位，不摆摘要行）。 */
  description?: string;
}

/** Open a skill's detail drawer. Global rows carry source/pluginKey so the
 * drawer can fetch files from the right global root; project rows carry the
 * runtime (claude/codex) so files resolve under the right skills/ root. */
export type OpenDetailFn = (
  name: string,
  scope: AssetScope,
  source: GlobalSkillSource | undefined,
  pluginKey: string | undefined,
  harness: AssetAgent,
) => void;

/** A labelled group of skills (global view only). Plugin groups carry enable
 * state + a runtime so the toggle can write back to the host config. */
export interface SkillGroup {
  label: string;
  harness: AssetAgent;
  source: GlobalSkillSource;
  /** `plugin@marketplace` for plugin groups; undefined for personal groups. */
  pluginKey?: string;
  /** 所属市场 = 仓库 namespace（服务端拆键得来）；个人组 undefined → 归「本地」。
   *  L1 分组与 Plugins 页同源（`lib/repo-groups.ts`）。 */
  namespace?: string;
  /** 插件包描述（包清单；个人组无）——折叠条名称下方摘要行。 */
  description?: string;
  /** Enable state for plugin groups (undefined → not applicable). */
  enabled?: boolean;
  /** 该组 harness 的插件行有安装面（installScopes 非空）→ 可整包卸载；
   *  undefined → 非插件组（§6-4 卸载门控数据行驱动）。 */
  installSurface?: boolean;
  /** 三档启用面（§4 ②推广·拍板 7-5/7-7 摆放）：视图相关档的行随组携带
   *  （user 归全局配置区、project/local 归项目下方，由 CategoryDetail 按摆放
   *  元数据过滤），PackBlock 逐行渲染循环钮；空/缺省 = 非插件组或无面。 */
  scopeStates?: GroupScopeState[];
  skills: SkillRow[];
}

/** 插件组单档启用面：CategoryDetail 从 PluginRow 行投影，PackBlock 只消费。 */
export interface GroupScopeState {
  scope: ToolScope;
  /** 该档覆写（行 enable 非 null 的投影；词表 on/off/inherit）。 */
  enable: EnableOverride;
  /** 行随身判据（与 server PUT 同分支）：非空 = 有安装面的 harness →
   *  三档三态循环；空 = 仅启用面 harness → on/off 布尔循环。 */
  installScopes: readonly ToolScope[];
}

/** 三态循环 inherit → on → off（仅启用面 harness 走 on ↔ off 二态，见下）。 */
export const NEXT_STATE: Record<EnableOverride, EnableOverride> = {
  inherit: 'on',
  on: 'off',
  off: 'inherit',
};

export const STATE_LABEL: Record<EnableOverride, 'skillGrid.enableDefault' | 'skillGrid.enableOn' | 'skillGrid.enableOff'> = {
  inherit: 'skillGrid.enableDefault',
  on: 'skillGrid.enableOn',
  off: 'skillGrid.enableOff',
};

export const SCOPE_LABEL: Record<ToolScope, 'skillGrid.scopeUser' | 'skillGrid.scopeProject' | 'skillGrid.scopeLocal'> = {
  user: 'skillGrid.scopeUser',
  project: 'skillGrid.scopeProject',
  local: 'skillGrid.scopeLocal',
};

/** 行随身判据（与 server PUT 同分支）：有安装面的 harness 三档三态；
 *  仅启用面的 harness（如 codex）on/off 布尔循环（inherit → 400）。 */
export const nextStateOf = (s: GroupScopeState): EnableOverride =>
  s.installScopes.length > 0 ? NEXT_STATE[s.enable] : s.enable === 'on' ? 'off' : 'on';

export type CyclePluginStateFn = (
  harness: PluginRuntime,
  key: string,
  scope: ToolScope,
  state: EnableOverride,
) => void | Promise<void>;

export type UninstallPluginFn = (harness: PluginRuntime, key: string) => void | Promise<void>;

/** Group project-scope skill files by their containing skill directory.
 * The `<harness-root>/skills/<name>/` shape is harness-agnostic (first path
 * segment = the harness root); the agent is taken from the server-set
 * `AssetEntry.harness` (never guessed from the path). Rows are keyed by
 * harness + name so two harnesses' same-named skills stay distinct. */
export function groupSkillRows(assets: AssetEntry[]): SkillRow[] {
  const m = new Map<string, { name: string; harness: AssetAgent; files: AssetEntry[]; description?: string }>();
  for (const a of assets) {
    const match = a.relPath.match(/^[^/]+\/skills\/([^/]+)\//);
    if (!match || !a.harness) continue;
    const name = match[1];
    const key = `${a.harness}\u0000${name}`;
    const entry = m.get(key) ?? { name, harness: a.harness, files: [] as AssetEntry[], description: a.description };
    entry.files.push(a);
    m.set(key, entry);
  }
  return [...m.values()]
    .map(({ name, harness, files, description }) => ({
      name,
      scope: 'project' as AssetScope,
      harness,
      files,
      ...(description ? { description } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
