import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import type { FileAssetCategory } from '../../install/file-assets.js';
import { getLibraryScan, invalidateScan } from '../../install/scan-cache.js';
import { importFromDir, importFromGit, importLibraryIntoMarket } from '../../market/import.js';
import { marketDir, readManifest } from '../../market/manifest.js';
import { marketIdOf } from '../../market/identity.js';
import { isInsideDir, toRelPosix } from '../../market/resolve.js';
import { checkMarketUpdates } from '../../market/updates.js';
import { refreshMarketItems, type RefreshResult } from '../../market/refresh.js';
import { ensureBuiltinMarket, isBuiltinMarketDir } from '../../market/builtin.js';

/**
 * 资源市场清单行（批 9）：libraries 行 + resolve 后有效路径 + 清单元数据 +
 * legacy 外部源标记。repo 读侧已把 path 解析为绝对路径（R11）。
 * dataRoot 由调用方传库实例值（生产 = `<dataDir>/data`；测试注入临时根）。
 */
async function marketItem(row: LibraryRowLike, dataRoot: string): Promise<Record<string, unknown>> {
  const managed = isInsideDir(row.path, marketDir(dataRoot));
  const manifest = managed ? await readManifest(row.path) : null;
  // 内置仓也登记在 libraries 里（落点是链接），但它既不是导入来的、也不能迁入/
  // 删除/查更新——右栏据此不摆那些按钮，别让它显示成「外部源」。
  const builtin = isBuiltinMarketDir(row.path, dataRoot);
  return {
    id: row.id,
    kind: row.kind,
    addedAt: row.addedAt,
    path: row.path,
    relPath: isInsideDir(row.path, dataRoot) ? toRelPosix(row.path, dataRoot) : null,
    resourceId: managed ? path.basename(row.path) : null,
    managed,
    builtin,
    // 仓库 namespace = 资源管理按它分块的那个名字（内置仓 = `weave`）；不在市场
    // 内的 legacy 外部源没有仓库可归。
    namespace: managed ? marketIdOf(row.path, marketDir(dataRoot)) : undefined,
    legacy: !manifest && !builtin,
    source: builtin ? 'builtin' : (manifest?.source ?? 'legacy'),
    origin: manifest?.origin ?? null,
    importedAt: manifest?.importedAt ?? null,
    commit: manifest?.commit ?? null,
    // 市场行资产类型 tag（skill/plugin/mods/mcp/…，0 计数不出现）；legacy 行同样扫
    tags: await assetTagsOf(row.path),
  };
}

/**
 * 资产类型 tag 聚合：一次编排四扫描（plugins 先算 → packRoots 排除包内资源，
 * skill 归 plugin 隶属），产出与资源管理文件树同词表的计数（0 计数不出现）。
 */
const FILE_TAG: Record<FileAssetCategory, string> = {
  command: 'command',
  agent: 'agent',
  workflow: 'workflow',
  rule: 'rules',
  'output-style': 'output-style',
};

async function scanAssetTags(libPath: string): Promise<Record<string, number>> {
  const { plugins, skills, mcp, files } = await getLibraryScan(libPath);
  const tags: Record<string, number> = {};
  const add = (tag: string, n: number) => {
    if (n > 0) tags[tag] = (tags[tag] ?? 0) + n;
  };
  add('skill', skills.length);
  add('mcp', mcp.length);
  for (const [cat, list] of Object.entries(files)) add(FILE_TAG[cat as FileAssetCategory] ?? cat, list.length);
  add('plugin', plugins.length);
  // mods ⊂ plugin（双 tag 语义，与 web file-tags mods→[plugin,mods] 一致）
  add('mods', plugins.filter((p) => p.kind === 'mod' || p.components.includes('mod')).length);
  return tags;
}

async function assetTagsOf(dir: string): Promise<Record<string, number>> {
  // legacy 外部源可能已被删除/不可读：降级为空 tag，不让整张清单 500
  try {
    return await scanAssetTags(dir);
  } catch {
    return {};
  }
}

/** marketItem 的入参形状（LibraryRow 的结构子集，测试注入同形对象）。 */
interface LibraryRowLike {
  id: number;
  kind: string;
  addedAt: string;
  path: string;
}

/**
 * 资源市场目录域路由：libraries CRUD、市场清单 / 双导入 / 查更新 / 刷新 / legacy
 * 迁入。返回 true = 本路由认领；false = 未命中。
 */
export async function handleMarketCatalogRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  _url: URL,
): Promise<boolean> {
  // --- libraries (asset sources for the install panel) ---
  if (pathname === '/libraries' && req.method === 'GET') {
    sendJson(res, 200, { libraries: deps.libraries ? deps.libraries.list() : [] });
    return true;
  }
  if (pathname === '/libraries' && req.method === 'POST') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    let body: { path?: string; kind?: string };
    try {
      body = JSON.parse(await readBody(req)) as { path?: string; kind?: string };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!body.path || !body.kind) {
      sendJson(res, 400, { error: 'Missing "path" or "kind"' });
      return true;
    }
    if (!['skill', 'mcp', 'both'].includes(body.kind)) {
      sendJson(res, 400, { error: 'Invalid "kind" (skill|mcp|both)' });
      return true;
    }
    const row = deps.libraries.add({
      path: body.path,
      kind: body.kind as 'skill' | 'mcp' | 'both',
    });
    deps.dataBus?.emit({ key: 'libraries' });
    sendJson(res, 201, row);
    return true;
  }
  const libAssetsMatch = pathname.match(/^\/libraries\/(\d+)\/assets$/);
  if (libAssetsMatch && req.method === 'GET') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const lib = deps.libraries.getById(Number(libAssetsMatch[1]));
    if (!lib) {
      sendJson(res, 404, { error: 'Library not found' });
      return true;
    }
    // 四扫描编排收编在 scan-cache（plugins 先行 → packRoots 排除：包内
    // skill/表面成分/mcp 隶属包，随包启停不独立安装）。缓存存原料，kind
    // 门控在此：plugins/files/mcp 门控、skills 不门控（维持现状）。
    const { plugins: allPlugins, skills, mcp: allMcp, files: allFiles } = await getLibraryScan(
      lib.path,
    );
    const plugins = lib.kind === 'skill' || lib.kind === 'both' ? allPlugins : [];
    const mcp = lib.kind === 'mcp' || lib.kind === 'both' ? allMcp : [];
    // files 按分类分组，出参按 web 契约摊平为扁平数组（每项自带 category）
    const files = lib.kind === 'skill' || lib.kind === 'both' ? Object.values(allFiles).flat() : null;
    sendJson(res, 200, { library: lib, skills, mcp, files, plugins });
    return true;
  }
  const libMatch = pathname.match(/^\/libraries\/(\d+)$/);
  if (libMatch && req.method === 'DELETE') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const libId = Number(libMatch[1]);
    const libRow = deps.libraries.getById(libId);
    if (libRow) await invalidateScan(libRow.path); // 外部目录不删库不删目录，清掉缓存文件
    deps.libraries.remove(libId);
    deps.dataBus?.emit({ key: 'libraries' });
    deps.dataBus?.emit({ key: 'market' });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // --- 资源市场（批 9）：清单 / 双导入 / legacy 外部源迁入 ---
  if (pathname === '/market' && req.method === 'GET') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const items = await Promise.all(
      deps.libraries.list().map((row) => marketItem(row, deps.libraries!.dataRoot)),
    );
    sendJson(res, 200, { items });
    return true;
  }
  if (pathname === '/market' && req.method === 'POST') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    let body: { kind?: string; path?: string; url?: string };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    // dataRoot 跟随库实例（生产 = `<dataDir>/data`；测试可注入临时根，读写两侧同根）
    const importDeps = { libraries: deps.libraries, dataRoot: deps.libraries.dataRoot };
    try {
      if (body.kind === 'dir' && body.path) {
        const imported = await importFromDir(body.path, importDeps);
        if (imported.refreshed) deps.fingerprintCache?.invalidate(imported.dir); // 覆盖重导 → 指纹失效
        await invalidateScan(imported.dir); // 源目录可能带旧 scans.json，导入后一律作废重扫
        deps.dataBus?.emit({ key: 'market' });
        sendJson(res, 201, {
          item: await marketItem(deps.libraries.getById(imported.libraryId)!, deps.libraries.dataRoot),
        });
      } else if (body.kind === 'git' && body.url) {
        const imported = await importFromGit(body.url, importDeps);
        if (imported.refreshed) deps.fingerprintCache?.invalidate(imported.dir);
        await invalidateScan(imported.dir);
        deps.dataBus?.emit({ key: 'market' });
        sendJson(res, 201, {
          item: await marketItem(deps.libraries.getById(imported.libraryId)!, deps.libraries.dataRoot),
        });
      } else {
        sendJson(res, 400, { error: 'Invalid body (kind: "dir" + path | "git" + url)' });
      }
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Import failed' });
    }
    return true;
  }
  // 批量检查市场缓存更新（M4）：比对 origin，只读不落库；body 可空 = 全量。
  if (pathname === '/market/check-updates' && req.method === 'POST') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    let body: { ids?: number[] } = {};
    const raw = (await readBody(req)).trim();
    if (raw) {
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
    }
    const rows = deps.libraries
      .list()
      // 内置仓无远程源：不进批量检查（否则只会在 UI 上显示成 unknown 徽标）。
      .filter((r) => !isBuiltinMarketDir(r.path, deps.libraries!.dataRoot))
      .filter((r) => !body.ids?.length || body.ids.includes(r.id));
    for (const r of rows) await invalidateScan(r.path); // 检查即重扫事件：之后同路径取新结果
    const results = await checkMarketUpdates(rows.map((r) => ({ id: r.id, dir: r.path })));
    deps.dataBus?.emit({ key: 'market' });
    sendJson(res, 200, { results });
    return true;
  }
  // 刷新市场缓存（M4 一键更新）：dir 重拷 / git 重 clone + 回写 commit；body 可空 = 全量。
  if (pathname === '/market/refresh' && req.method === 'POST') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    let body: { ids?: number[] } = {};
    const raw = (await readBody(req)).trim();
    if (raw) {
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
    }
    const selected = deps.libraries
      .list()
      .filter((r) => !body.ids?.length || body.ids.includes(r.id));
    // 内置仓的「刷新」= 重新从包内落地：它不是导入来的，没有可回拷的 origin；
    // 重铺同时会把此前因链接不可用而落成副本的落点改回链接。
    const builtinResults: RefreshResult[] = [];
    for (const row of selected.filter((r) => isBuiltinMarketDir(r.path, deps.libraries!.dataRoot))) {
      const r = await ensureBuiltinMarket({ libraries: deps.libraries });
      builtinResults.push({ id: row.id, status: r.error ? 'failed' : 'refreshed' });
    }
    const targets = selected
      .filter((r) => !isBuiltinMarketDir(r.path, deps.libraries!.dataRoot))
      .map((r) => ({ id: r.id, dir: r.path }));
    const results = [
      ...(await refreshMarketItems(targets, {
        libraries: deps.libraries,
        dataRoot: deps.libraries.dataRoot,
      })),
      ...builtinResults,
    ];
    const dirOf = new Map(targets.map((t) => [t.id, t.dir]));
    for (const r of results) {
      if (r.status === 'refreshed') {
        const dir = dirOf.get(r.id);
        if (dir) {
          deps.fingerprintCache?.invalidate(dir);
          await invalidateScan(dir);
        }
      }
    }
    deps.dataBus?.emit({ key: 'market' });
    sendJson(res, 200, { results });
    return true;
  }
  const migrateMatch = pathname.match(/^\/libraries\/(\d+)\/market-import$/);
  if (migrateMatch && req.method === 'POST') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const row = deps.libraries.getById(Number(migrateMatch[1]));
    if (!row) {
      sendJson(res, 404, { error: 'Library not found' });
      return true;
    }
    try {
      const oldPath = row.path;
      const imported = await importLibraryIntoMarket(row, {
        libraries: deps.libraries,
        dataRoot: deps.libraries.dataRoot,
      });
      await invalidateScan(oldPath); // 外部源残留的 scans.json 清掉
      await invalidateScan(imported.dir); // 拷贝可能带进旧 scans.json，不作数
      sendJson(res, 200, {
        item: await marketItem(deps.libraries.getById(imported.libraryId)!, deps.libraries.dataRoot),
      });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Import failed' });
    }
    return true;
  }
  return false;
}
