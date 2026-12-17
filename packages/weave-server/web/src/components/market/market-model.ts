import {
  api,
  type AssetAgent,
  type InstallCapabilities,
  type MarketItem,
  type MarketUpdateStatus,
} from '@/lib/api';
import { capabilitiesOf } from '@/lib/install-capabilities';
import type { LibraryAssets, MarketRow } from '@/lib/market-rows';

export async function fetchLibraryAssets(id: number): Promise<LibraryAssets> {
  const r = await api.listLibraryAssets(id);
  const roots = (r.plugins ?? []).map((p) => p.relPath);
  const inPack = (rel: string) =>
    roots.some((root) => root === '' || rel === root || rel.startsWith(`${root}/`));
  return {
    skills: (r.skills ?? []).filter((s) => !inPack(s.relPath)),
    mcp: r.mcp ?? [],
    files: r.files ?? [],
    plugins: r.plugins ?? [],
  };
}

/** MCP 配置虚拟源 id（不存在于 libraries 表；-1 安全）。 */
export const MCP_VIEW_ID = -1;

/** 检查更新结果的会话级缓存（sessionStorage）：关闭市场页再开还在，关标签页即失。
 *  状态是「与 origin 比对的快照」，缓存按 checkedAt 过 30 分钟作废（比不查更误导）。 */
const CHECK_CACHE_KEY = 'weave.market-check';
const CHECK_CACHE_TTL_MS = 30 * 60_000;

interface CheckCacheEntry {
  id: number;
  status: MarketUpdateStatus;
  checkedAt: number;
}

export function loadCheckCache(): { status: Map<number, MarketUpdateStatus>; checkedAt: number } {
  try {
    const raw = sessionStorage.getItem(CHECK_CACHE_KEY);
    if (!raw) return { status: new Map(), checkedAt: 0 };
    const parsed = JSON.parse(raw) as CheckCacheEntry[];
    if (!Array.isArray(parsed) || parsed.length === 0) return { status: new Map(), checkedAt: 0 };
    const newest = Math.max(...parsed.map((e) => e.checkedAt));
    if (Date.now() - newest > CHECK_CACHE_TTL_MS) return { status: new Map(), checkedAt: 0 };
    return { status: new Map(parsed.map((e) => [e.id, e.status])), checkedAt: newest };
  } catch {
    return { status: new Map(), checkedAt: 0 };
  }
}

export function saveCheckCache(status: Map<number, MarketUpdateStatus>, checkedAt: number): void {
  try {
    const entries: CheckCacheEntry[] = [...status.entries()].map(([id, s]) => ({
      id,
      status: s,
      checkedAt,
    }));
    sessionStorage.setItem(CHECK_CACHE_KEY, JSON.stringify(entries));
  } catch {
    // 存储满/隐私模式：缓存缺席 = 下次打开重新查，不碍事
  }
}

export function splitMarketSources(market: MarketItem[]) {
  return {
    builtinMarkets: market.filter((m) => m.source === 'builtin'),
    localMarkets: market.filter((m) => m.source === 'dir' || m.source === 'legacy'),
    gitMarkets: market.filter((m) => m.source === 'git'),
  };
}

export function bulkHarnessesOf(
  rows: MarketRow[],
  bulkSelected: string[],
  capabilities: InstallCapabilities | null,
): AssetAgent[] {
  const set = new Set<AssetAgent>();
  for (const r of rows.filter((x) => bulkSelected.includes(x.uid))) {
    if (r.shared) set.add(r.shared.harness);
    else if (r.plugin) for (const h of r.plugin.targets) set.add(h);
    else {
      const category = r.kind === 'plugin' ? 'skill' : r.kind;
      for (const s of capabilitiesOf(category, capabilities).surfaces) set.add(s.harness);
    }
  }
  return [...set];
}
