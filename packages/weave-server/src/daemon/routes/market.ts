import path from 'node:path';
import { homedir } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HARNESS_DIRS, HARNESS_INSTRUCTION_FILES, HARNESS_NAMES, type Harness, type ToolScope } from '@weavecode/core';
import { checkHarness } from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import { sendFileDownload } from '../file-response.js';
import { FingerprintCache } from '../../install/fingerprint.js';
import {
  listAssetDirFiles,
  readAssetDirFile,
  resolveAssetDirFile,
  isDirectoryFollow,
} from '../../install/global-config.js';
import {
  readGlobalSkillGroups,
  resolveGlobalSkillDir,
  listGlobalSkillFiles,
  readGlobalSkillFile,
  resolveGlobalSkillFile,
  skillSourceHarness,
} from '../../install/global-skills.js';
import type { GlobalSkillSource } from '../../install/global-skills.js';
import { readProjectFile, readGlobalFile, resolveProjectFile, PathEscapeError, FileTooLargeError } from '../../install/reader.js';
import { readMcpRows } from '../../install/mcp-rows.js';
import { applyUpdate, syncAll } from '../../install/apply-update.js';
import { buildLibraryIndex } from '../../install/library-index.js';
import { detectUpdates } from '../../install/updates.js';
import { detectPluginTemplateUpdates } from '../../install/plugin-templates.js';
import { detectInitFileUpdates, detectInitHealth, detectInitVersionLag, needsInit } from '../../install/init-files.js';
import { WEAVE_VERSION } from '../../version.js';
import { AssetNotFoundError } from '../../install/installer.js';
import { readPluginRows } from '../../install/plugin-rows.js';
import { marketDir } from '../../market/manifest.js';
import { isInsideDir } from '../../market/resolve.js';
import { isBuiltinMarketDir } from '../../market/builtin.js';
import { removeInstalled } from '@weavecode/harness';
import { syncPlugins } from '../../hooks/plugin-project-state.js';
import {
  mcpEnableSurfaceFor,
  pluginStateSurfaces,
  pluginSurfaces,
} from '../../surfaces.js';
import { harnessParamOf, harnessQueryOf, resolveProjectHarness } from '../project-harnesses.js';
import { handleMarketCatalogRoutes } from './market-catalog.js';
import { handleMarketInstallRoutes } from './market-install.js';
import type { PluginSurface } from '@weavecode/harness';

/** Map reader errors to HTTP statuses (403 escape / 413 too large / 404 missing). */
function sendReaderError(res: ServerResponse, e: unknown): void {
  if (e instanceof PathEscapeError) {
    res.statusCode = 403;
  } else if (e instanceof FileTooLargeError) {
    res.statusCode = 413;
  } else if (e instanceof AssetNotFoundError) {
    res.statusCode = 404;
  } else {
    res.statusCode = 400;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ error: e instanceof Error ? e.message : 'Read failed' }));
}

/** 全局文件路径归属的 harness（顶层目录归各 harness userDir；指令文件唯一归属）。 */
function harnessOfGlobalFile(relPath: string): Harness | null {
  const posix = relPath.replace(/\\/g, '/');
  const top = posix.split('/')[0] ?? '';
  const byDir = HARNESS_NAMES.find((h) => HARNESS_DIRS[h].userDir === top);
  if (byDir) return byDir;
  const byInstruction = HARNESS_NAMES.filter((h) =>
    (HARNESS_INSTRUCTION_FILES[h] as readonly string[]).includes(posix),
  );
  return byInstruction.length === 1 ? byInstruction[0]! : null;
}

/**
 * 资源/安装域路由：市场删除 / install/uninstall、内置 MCP 安装、MCP 行与启停、
 * 更新检测/单项更新/全量同步、项目文件读取、全局 skill、插件行与卸载。
 * 返回 true = 本路由认领；false = 未命中。
 */
export async function handleMarketRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (await handleMarketCatalogRoutes(req, res, deps, pathname, url)) return true;
  // 插件面取用缝：deps.pluginSurfaceOf（测试注入）优先；缺省经 registry 按名取。
  const pluginSurfaceOf = (harness: Harness): PluginSurface | null =>
    deps.pluginSurfaceOf?.(harness) ??
    pluginSurfaces().find((p) => p.harness === harness)?.surface ??
    null;
  if (await handleMarketInstallRoutes(req, res, deps, pathname, pluginSurfaceOf)) return true;
  const marketMatch = pathname.match(/^\/market\/(\d+)$/);
  if (marketMatch && req.method === 'DELETE') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const row = deps.libraries.getById(Number(marketMatch[1]));
    if (!row) {
      sendJson(res, 404, { error: 'Library not found' });
      return true;
    }
    if (isBuiltinMarketDir(row.path, deps.libraries.dataRoot)) {
      sendJson(res, 409, {
        error: 'Built-in market is owned by weave and cannot be deleted',
        note: 'It is re-materialized from @weavecode/templates on every daemon start.',
      });
      return true;
    }
    if (!isInsideDir(row.path, marketDir(deps.libraries.dataRoot))) {
      sendJson(res, 400, { error: 'Not a market resource (legacy row — use DELETE /libraries/:id)' });
      return true;
    }
    // 层 1 反向收口：weave 经 globalInstall 注册进宿主的市场（`marketplace add`
    // 的就是该目录）一并注销——否则 known_marketplaces 指向已删目录成悬空注册。
    // 宿主的 marketplace remove 会**级联卸载**该市场的插件（连同其数据）——
    // 破坏性，前端已加确认弹窗。skills 等装面副本不在此列，保留。
    // best-effort：CLI 缺失/旧版不该堵死市场移除，warning 带回前端提示。
    const warnings: string[] = [];
    for (const { harness } of pluginSurfaces()) {
      const surface = pluginSurfaceOf(harness);
      if (!surface) continue;
      try {
        await surface.removeMarketplace(row.path);
      } catch (e) {
        warnings.push(
          `Host marketplace deregistration failed (${harness}): ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    // 市场落点可能是链接（全局位置优先链接）：必须 lstat 判定后 unlink，
    // 裸 rm -rf 会把链接当目录递归删而删穿到包内/外部源。
    await removeInstalled(row.path);
    deps.libraries.remove(row.id);
    deps.dataBus?.emit({ key: 'market' });
    deps.dataBus?.emit({ key: 'libraries' });
    // 简化裁决：只删市场目录与 libraries 行；非插件装面副本（链接/复制）不级联。
    sendJson(res, 200, {
      ok: true,
      removed: row.path,
      installedCopiesKept: true,
      ...(warnings.length ? { warning: warnings.join('; ') } : {}),
      note: 'The host cascade-uninstalls plugins installed from this market; other installed copies are kept.',
    });
    return true;
  }

  // --- project asset file reader (e.g. a skill's SKILL.md; allowed roots only —
  // the whole-project preview lives in project-files.ts) ---
  const fileMatch = pathname.match(/^\/projects\/(\d+)\/asset-file$/);
  if (fileMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(fileMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const relPath = url.searchParams.get('path');
    if (!relPath) {
      sendJson(res, 400, { error: 'Missing "path" query parameter' });
      return true;
    }
    try {
      if (url.searchParams.get('dl') === '1') {
        const abs = resolveProjectFile(project.path, relPath);
        sendFileDownload(req, res, abs, path.posix.basename(relPath));
        return true;
      }
      const file = await readProjectFile(project.path, relPath);
      sendJson(res, 200, { path: relPath, content: file.content, size: file.size });
    } catch (e) {
      sendReaderError(res, e);
    }
    return true;
  }

  // --- machine-level file reader (~/.claude/…, ~/.codex/…) for the global tree ---
  if (pathname === '/global-file' && req.method === 'GET') {
    const relPath = url.searchParams.get('path');
    if (!relPath) {
      sendJson(res, 400, { error: 'Missing "path" query parameter' });
      return true;
    }
    const hq = harnessQueryOf(url.searchParams);
    if (!hq.ok) {
      sendJson(res, 400, { error: hq.error });
      return true;
    }
    const owner = harnessOfGlobalFile(relPath);
    if (hq.harness && owner && owner !== hq.harness) {
      sendJson(res, 400, { error: 'Conflicting "harness" and file ownership' });
      return true;
    }
    const harness = hq.harness ?? owner;
    try {
      if (url.searchParams.get('dl') === '1') {
        const abs = resolveProjectFile(homedir(), relPath);
        sendFileDownload(req, res, abs, path.posix.basename(relPath));
        return true;
      }
      const file = await readGlobalFile(relPath);
      sendJson(res, 200, {
        path: relPath,
        content: file.content,
        size: file.size,
        ...(harness ? { harness } : {}),
      });
    } catch (e) {
      sendReaderError(res, e);
    }
    return true;
  }

  // --- mcp servers (工具行：claude 项目 .mcp.json / user ~/.claude.json + codex user config.toml) ---
  const mcpMatch = pathname.match(/^\/projects\/(\d+)\/mcp$/);
  if (mcpMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(mcpMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, { rows: await readMcpRows(project.path) });
    return true;
  }

  // --- harness health checks (read-only, 批 8): structured results from core,
  // rendered by each client's own dictionary ---
  const harnessChecksMatch = pathname.match(/^\/projects\/(\d+)\/harness-checks$/);
  if (harnessChecksMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(harnessChecksMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    sendJson(res, 200, { checks: await checkHarness(project.path) });
    return true;
  }

  // --- 市场库资产文件浏览（资源市场查看器：skill / 插件包整目录）。rel 由
  //     服务端拼到库根下判界，客户端不交绝对路径；软链跟随同全局 skill 端点 ---
  const libSkillFilesMatch = pathname.match(/^\/libraries\/(\d+)\/asset-files$/);
  if (libSkillFilesMatch && req.method === 'GET') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const lib = deps.libraries.getById(Number(libSkillFilesMatch[1]));
    if (!lib) {
      sendJson(res, 404, { error: 'Library not found' });
      return true;
    }
    const relParam = url.searchParams.get('rel');
    if (relParam === null) {
      sendJson(res, 400, { error: 'Missing "rel" query parameter' });
      return true;
    }
    const rel = relParam === '' ? '.' : relParam;
    const posix = path.normalize(rel).replace(/\\/g, '/');
    if (path.isAbsolute(relParam) || posix.split('/').some((seg) => seg === '..')) {
      sendJson(res, 400, { error: 'Invalid "rel"' });
      return true;
    }
    const dir = path.join(lib.path, posix);
    if (!(await isDirectoryFollow(dir))) {
      sendJson(res, 404, { error: 'Asset directory not found' });
      return true;
    }
    sendJson(res, 200, { files: await listAssetDirFiles(dir) });
    return true;
  }
  const libSkillFileMatch = pathname.match(/^\/libraries\/(\d+)\/asset-file$/);
  if (libSkillFileMatch && req.method === 'GET') {
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    const lib = deps.libraries.getById(Number(libSkillFileMatch[1]));
    if (!lib) {
      sendJson(res, 404, { error: 'Library not found' });
      return true;
    }
    const relParam = url.searchParams.get('rel');
    const filePath = url.searchParams.get('path');
    if (relParam === null || !filePath) {
      sendJson(res, 400, { error: 'Missing "rel" or "path" query parameter' });
      return true;
    }
    const rel = relParam === '' ? '.' : relParam;
    const posix = path.normalize(rel).replace(/\\/g, '/');
    if (path.isAbsolute(relParam) || posix.split('/').some((seg) => seg === '..')) {
      sendJson(res, 400, { error: 'Invalid "rel"' });
      return true;
    }
    const dir = path.join(lib.path, posix);
    if (!(await isDirectoryFollow(dir))) {
      sendJson(res, 404, { error: 'Asset directory not found' });
      return true;
    }
    try {
      if (url.searchParams.get('dl') === '1') {
        const { abs } = await resolveAssetDirFile(dir, filePath);
        sendFileDownload(req, res, abs, path.posix.basename(filePath));
        return true;
      }
      const file = await readAssetDirFile(dir, filePath);
      sendJson(res, 200, { path: filePath, content: file.content, size: file.size });
    } catch (e) {
      sendReaderError(res, e);
    }
    return true;
  }

  // --- global skills (grouped: personal + plugin, all registered harnesses) ---
  const globalSkillsMatch = pathname.match(/^\/projects\/(\d+)\/skills\/global$/);
  if (globalSkillsMatch && req.method === 'GET') {
    const hq = harnessQueryOf(url.searchParams);
    if (!hq.ok) {
      sendJson(res, 400, { error: hq.error });
      return true;
    }
    const groups = await readGlobalSkillGroups();
    sendJson(res, 200, {
      groups: hq.harness ? groups.filter((g) => g.harness === hq.harness) : groups,
    });
    return true;
  }

  // --- global skill file listing (resolves symlinks; source/name/pluginKey
  // identify the skill so the client never supplies an arbitrary path) ---
  const globalSkillFilesMatch = pathname.match(/^\/projects\/(\d+)\/skills\/global\/files$/);
  if (globalSkillFilesMatch && req.method === 'GET') {
    const hq = harnessQueryOf(url.searchParams);
    if (!hq.ok) {
      sendJson(res, 400, { error: hq.error });
      return true;
    }
    const source = url.searchParams.get('source');
    const name = url.searchParams.get('name');
    const pluginKey = url.searchParams.get('pluginKey') ?? undefined;
    if (!source || !name) {
      sendJson(res, 400, { error: 'Missing "source" or "name" query parameter' });
      return true;
    }
    const sourceHarness = skillSourceHarness(source);
    if (!sourceHarness) {
      sendJson(res, 400, { error: 'Invalid "source"' });
      return true;
    }
    if (hq.harness && hq.harness !== sourceHarness) {
      sendJson(res, 400, { error: 'Conflicting "harness" and "source"' });
      return true;
    }
    const dir = await resolveGlobalSkillDir(source as GlobalSkillSource, name, pluginKey);
    if (!dir) {
      sendJson(res, 404, { error: 'Skill not found' });
      return true;
    }
    sendJson(res, 200, { files: await listGlobalSkillFiles(dir, sourceHarness), harness: sourceHarness });
    return true;
  }

  // --- global skill file content (reads through symlinks; path is relative
  // to the resolved skill dir and confined to it) ---
  const globalSkillFileMatch = pathname.match(/^\/projects\/(\d+)\/skills\/global\/file$/);
  if (globalSkillFileMatch && req.method === 'GET') {
    const hq = harnessQueryOf(url.searchParams);
    if (!hq.ok) {
      sendJson(res, 400, { error: hq.error });
      return true;
    }
    const source = url.searchParams.get('source');
    const name = url.searchParams.get('name');
    const pluginKey = url.searchParams.get('pluginKey') ?? undefined;
    const relPath = url.searchParams.get('path');
    if (!source || !name || !relPath) {
      sendJson(res, 400, { error: 'Missing "source", "name" or "path" query parameter' });
      return true;
    }
    const sourceHarness = skillSourceHarness(source);
    if (!sourceHarness) {
      sendJson(res, 400, { error: 'Invalid "source"' });
      return true;
    }
    if (hq.harness && hq.harness !== sourceHarness) {
      sendJson(res, 400, { error: 'Conflicting "harness" and "source"' });
      return true;
    }
    const dir = await resolveGlobalSkillDir(source as GlobalSkillSource, name, pluginKey);
    if (!dir) {
      sendJson(res, 404, { error: 'Skill not found' });
      return true;
    }
    try {
      if (url.searchParams.get('dl') === '1') {
        const { abs } = await resolveGlobalSkillFile(dir, relPath);
        sendFileDownload(req, res, abs, path.posix.basename(relPath));
        return true;
      }
      const file = await readGlobalSkillFile(dir, relPath);
      sendJson(res, 200, { path: relPath, content: file.content, size: file.size, harness: sourceHarness });
    } catch (e) {
      sendReaderError(res, e);
    }
    return true;
  }

  // --- plugin tool rows (工具对象模型：每键 × 每可装档一行；effective 服务端
  //     唯一解析，PluginEnabledMap 的替换面) ---
  const pluginStateMatch = pathname.match(/^\/projects\/(\d+)\/plugins\/state$/);
  if (pluginStateMatch) {
    const project = deps.projects.getById(Number(pluginStateMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (req.method === 'GET') {
      sendJson(res, 200, { rows: await readPluginRows(project.path) });
      return true;
    }
    if (req.method === 'PUT') {
      let body: { harness?: unknown; key?: string; scope?: string; state?: string };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const hp = harnessParamOf(body);
      if (!hp.ok) {
        sendJson(res, 400, { error: hp.error });
        return true;
      }
      if (
        !body.key ||
        !body.scope ||
        !['user', 'project', 'local'].includes(body.scope) ||
        !body.state ||
        !['on', 'off', 'inherit'].includes(body.state)
      ) {
        sendJson(res, 400, {
          error: 'Missing or invalid "key"/"scope" (user|project|local)/"state" (on|off|inherit)',
        });
        return true;
      }
      const resolved = await resolveProjectHarness(project.path, hp.harness);
      if (!resolved.ok) {
        sendJson(res, resolved.status, { error: resolved.error });
        return true;
      }
      const harness = resolved.harness;
      const scope = body.scope as 'user' | 'project' | 'local';
      const state = body.state as 'on' | 'off' | 'inherit';
      try {
        const installFace = pluginSurfaces().find((p) => p.harness === harness);
        if (installFace) {
          const surface = pluginSurfaceOf(harness);
          if (!surface) {
            sendJson(res, 400, { error: `Harness "${harness}" has no plugin surface` });
            return true;
          }
          await surface.setEnabledOverride(project.path, scope, body.key, state);
        } else {
          // 仅启用面 harness（codex）：只有 user 档布尔写，无 inherit 删除语义。
          const stateFace = pluginStateSurfaces().find((s) => s.harness === harness);
          if (!stateFace) {
            sendJson(res, 400, { error: `Harness "${harness}" has no plugin surface` });
            return true;
          }
          if (scope !== 'user' || state === 'inherit') {
            sendJson(res, 400, {
              error: `Harness "${harness}" only supports user-scope on/off overrides`,
            });
            return true;
          }
          await stateFace.state.writeGlobalEnabled(body.key, state === 'on');
        }
        // 插件启停域变化 → 包视图（ToolkitSection）与行消费方（SkillGrid 徽标）重拉。
        deps.dataBus?.emit({ key: 'toolkit' });
        sendJson(res, 200, { ok: true, harness });
      } catch (e) {
        sendJson(res, 400, { error: e instanceof Error ? e.message : 'Plugin state write failed' });
      }
      return true;
    }
  }

  // --- plugin pack uninstall (harness-level, by registry key; works even
  //     after the market copy is gone — ToolkitSection rescans market roots,
  //     this is the only way off installed_plugins.json) ---
  const pluginUninstallMatch = pathname.match(/^\/projects\/(\d+)\/plugins\/uninstall$/);
  if (pluginUninstallMatch && req.method === 'POST') {
    let body: { harness?: unknown; key?: string };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const hp = harnessParamOf(body);
    if (!hp.ok) {
      sendJson(res, 400, { error: hp.error });
      return true;
    }
    if (!body.key) {
      sendJson(res, 400, { error: 'Missing "key"' });
      return true;
    }
    const project = deps.projects.getById(Number(pluginUninstallMatch[1]));
    const resolved = await resolveProjectHarness(project?.path ?? null, hp.harness);
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return true;
    }
    const harness = resolved.harness;
    try {
      // 声明了 plugins 槽才可卸；未补槽的 harness → 400。
      const surface = pluginSurfaceOf(harness);
      if (!surface) {
        sendJson(res, 400, { error: `Harness "${harness}" has no plugin surface` });
        return true;
      }
      const { name, market } = surface.parsePluginKey(body.key);
      await surface.uninstall(name, market);
      sendJson(res, 200, { ok: true, harness });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Plugin uninstall failed' });
    }
    return true;
  }

  // --- MCP enable/disable overrides (project settings.json；词表 = 工具对象模型) ---
  const mcpEnableMatch = pathname.match(/^\/projects\/(\d+)\/mcp\/enable$/);
  if (mcpEnableMatch) {
    const project = deps.projects.getById(Number(mcpEnableMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (req.method === 'PUT') {
      let body: { harness?: unknown; name?: string; state?: string };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const hp = harnessParamOf(body);
      if (!hp.ok) {
        sendJson(res, 400, { error: hp.error });
        return true;
      }
      if (!body.name || !body.state) {
        sendJson(res, 400, { error: 'Missing "name" or "state"' });
        return true;
      }
      if (!['on', 'off', 'inherit'].includes(body.state)) {
        sendJson(res, 400, { error: 'Invalid "state" (on|off|inherit)' });
        return true;
      }
      const resolved = await resolveProjectHarness(project.path, hp.harness);
      if (!resolved.ok) {
        sendJson(res, resolved.status, { error: resolved.error });
        return true;
      }
      const harness = resolved.harness;
      const surface = mcpEnableSurfaceFor(harness);
      const write = surface?.mcpEnableWrite;
      if (!surface || !write) {
        sendJson(res, 400, { error: `Harness "${harness}" has no MCP enable surface` });
        return true;
      }
      const stateMap = { on: 'enabled', off: 'disabled', inherit: 'default' } as const;
      await write.call(surface, project.path, body.name, stateMap[body.state as 'on' | 'off' | 'inherit']);
      sendJson(res, 200, { ok: true, harness });
      return true;
    }
  }

  // --- update detection (installed assets vs library sources) ---
  const updatesMatch = pathname.match(/^\/projects\/(\d+)\/updates$/);
  if (updatesMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(updatesMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const cache = deps.fingerprintCache ?? new FingerprintCache();
    if (!deps.libraries) {
      // 项目自有 weave 源（`.weave/plugins` 模板）与 init 生成物都不依赖 libraries
      // ——无库时照样报漂移（init 那半边是「待 init」提醒的唯一数据源）。
      const pluginTemplates = await detectPluginTemplateUpdates(project.path, cache);
      const initFiles = await detectInitFileUpdates(project.path);
      const versionLag = await detectInitVersionLag(project.path);
      const initHealth = await detectInitHealth(project.path);
      const missingFiles = [
        ...new Set([
          ...initHealth.missing,
          ...initFiles.filter((f) => f.outdated && f.missing).map((f) => f.relPath),
        ]),
      ];
      sendJson(res, 200, {
        skills: [],
        mcp: [],
        files: [],
        pluginTemplates,
        initFiles,
        available:
          pluginTemplates.filter((t) => t.outdated).length
          + initFiles.filter((f) => f.outdated && f.syncClass === 'auto').length,
        needsInit: needsInit(initFiles),
        initVersionBehind: versionLag.behind,
        missingFiles,
        initVersion: versionLag.initVersion,
        weaveVersion: WEAVE_VERSION,
      });
      return true;
    }
    const report = await detectUpdates(project.path, deps.libraries.list(), cache);
    sendJson(res, 200, report);
    return true;
  }

  // --- apply a single update (overwrite one asset from its source) ---
  const updateMatch = pathname.match(/^\/projects\/(\d+)\/update$/);
  if (updateMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(updateMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    let body: {
      category?: string;
      name?: string;
      scope?: ToolScope;
      harness?: unknown;
    };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const hp = harnessParamOf(body);
    if (!hp.ok) {
      sendJson(res, 400, { error: hp.error });
      return true;
    }
    if (!body.category || !body.name || !body.scope) {
      sendJson(res, 400, { error: 'Missing "category", "name", or "scope"' });
      return true;
    }
    const validCategories = ['skill', 'mcp', 'command', 'agent', 'workflow', 'rule', 'output-style'];
    if (!validCategories.includes(body.category)) {
      sendJson(res, 400, { error: 'Invalid "category"' });
      return true;
    }
    if (body.scope === 'local' && body.category !== 'mcp') {
      sendJson(res, 400, { error: 'Only MCP supports the "local" scope' });
      return true;
    }
    const resolved = await resolveProjectHarness(project.path, hp.harness);
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return true;
    }
    const harness = resolved.harness;
    try {
      const index = await buildLibraryIndex(deps.libraries.list());
      await applyUpdate(
        project.path,
        {
          category: body.category as 'skill' | 'mcp' | 'command' | 'agent' | 'workflow' | 'rule' | 'output-style',
          name: body.name,
          scope: body.scope,
          harness,
        },
        index,
      );
      deps.fingerprintCache?.invalidatePath(project.path);
      sendJson(res, 200, { ok: true, category: body.category, name: body.name, scope: body.scope, harness });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Update failed' });
    }
    return true;
  }

  // --- sync all outdated assets ---
  const syncMatch = pathname.match(/^\/projects\/(\d+)\/sync-all$/);
  if (syncMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(syncMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!deps.libraries) {
      sendJson(res, 503, { error: 'Libraries unavailable' });
      return true;
    }
    try {
      const cache = deps.fingerprintCache ?? new FingerprintCache();
      const result = await syncAll(project.path, deps.libraries.list(), cache);
      cache.invalidatePath(project.path);
      // 插件同步 additive 追加
      let payload: unknown = result;
      try {
        const knownIds = deps.hookPlugins?.list().map((p) => p.id) ?? [];
        const syncedAt = syncPlugins(project, knownIds, { projects: deps.projects });
        payload = { ...result, pluginSync: { syncedAt } };
      } catch {
        // 失败只丢附加字段，不改资产同步结果（R8）
      }
      sendJson(res, 200, payload);
      // 角标对账：物化落点是 `.claude/` 副本（不动 `.weave/plugins` 源），不会
      // 触发 plugin.reloaded——同步动作自己推一帧绝对值，其他客户端才不用等 hover。
      void deps.updatesRefresher?.refreshNow(true);
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Sync failed' });
    }
    return true;
  }

  return false;
}
