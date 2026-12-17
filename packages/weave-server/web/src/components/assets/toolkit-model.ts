import type { Harness } from '@weavecode/core/harness';
import type { EnableOverride } from '@weavecode/core/tool';
import type { AssetScope, ToolkitPack } from '@/lib/api';
import type { MessageKey } from '@/i18n/dict';
import { groupByRepo, type RepoGroup } from '@/lib/repo-groups';

/** 导出给 MarketModal 插件行复用（同一 kind 徽标语言）。 */
export const KIND_KEY: Record<ToolkitPack['kind'], MessageKey> = {
  skill: 'toolkit.kind.skill',
  hook: 'toolkit.kind.hook',
  mod: 'toolkit.kind.mod',
  rule: 'toolkit.kind.rule',
  surface: 'toolkit.kind.surface',
};

export const KIND_STYLES: Record<ToolkitPack['kind'], string> = {
  skill: 'bg-emerald-900/40 text-emerald-300',
  hook: 'bg-blue-900/40 text-blue-300',
  mod: 'bg-purple-900/40 text-purple-300',
  rule: 'bg-amber-900/40 text-amber-300',
  surface: 'bg-neutral-800 text-neutral-300',
};

export const PROV_KEY: Record<ToolkitPack['provenance'], MessageKey> = {
  builtin: 'toolkit.prov.builtin',
  market: 'toolkit.prov.market',
};

/** user 档启停三态循环 inherit → on → off → inherit（与 McpGrid 同序）。 */
export const NEXT_STATE: Record<EnableOverride, EnableOverride> = {
  inherit: 'on',
  on: 'off',
  off: 'inherit',
};

export const STATE_LABEL: Record<
  EnableOverride,
  'toolkit.enableDefault' | 'toolkit.enableOn' | 'toolkit.enableOff'
> = {
  inherit: 'toolkit.enableDefault',
  on: 'toolkit.enableOn',
  off: 'toolkit.enableOff',
};

/** 包直接放在扫描根下（`scope` 为空）= 没有父级文件夹可作汇总单位 → 单列一块。 */
export const SCOPE_ROOT_KEY = '__root__';

/** L2 折叠块：一个 scope 文件夹（扫描根的直接子目录 = 父级文件夹汇总单位）。 */
export interface ScopeGroup {
  key: string;
  scope: string;
  packs: ToolkitPack[];
}

export function groupByScope(packs: ToolkitPack[]): ScopeGroup[] {
  const byScope = new Map<string, ScopeGroup>();
  for (const p of packs) {
    const key = p.scope || SCOPE_ROOT_KEY;
    const entry = byScope.get(key) ?? { key, scope: p.scope, packs: [] };
    entry.packs.push(p);
    byScope.set(key, entry);
  }
  return [...byScope.values()];
}

export function visibleToolkitPacks(
  packs: ToolkitPack[] | null,
  runtimeTab: Harness | 'all',
  scope: AssetScope,
): ToolkitPack[] {
  if (!packs) return [];
  return packs.filter(
    (p) =>
      !p.weavePack &&
      (runtimeTab === 'all' || p.targets.includes(runtimeTab)) &&
      // user 视图（独立安装管理面）：未安装的 CC 包不展示——安装入口在资源
      // 市场，这里不再摆「安装」空行（2026-11-16 用户裁决）。
      !(scope === 'user' && !!p.key && !p.installed),
  );
}

export type ToolkitRepo = RepoGroup<ToolkitPack>;

export function repoScopes(repo: ToolkitRepo): ScopeGroup[] {
  return groupByScope(repo.groups);
}

export function isFlatRepo(repo: ToolkitRepo): boolean {
  const scopes = repoScopes(repo);
  return scopes.length === 1 && scopes[0]!.key === SCOPE_ROOT_KEY;
}

export function allFoldKeysOf(repos: ToolkitRepo[]): string[] {
  return repos.flatMap((r) => [
    r.key,
    ...(isFlatRepo(r) ? [] : repoScopes(r).map((s) => `${r.key}:${s.key}`)),
  ]);
}

export function toolkitReposOf(visible: ToolkitPack[]): ToolkitRepo[] {
  return groupByRepo(visible);
}

export function packRowKey(p: ToolkitPack): string {
  return `${p.provenance}:${p.sourceRoot}:${p.id}`;
}
