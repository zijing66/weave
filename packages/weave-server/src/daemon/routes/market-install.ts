import { homedir } from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Harness, ToolScope } from '@weavecode/core';
import {
  CodexTomlCorruptError,
  McpConfigValidationError,
  assertMcpServerName,
  normalizeMcpServerConfig,
  normalizeMcpServersMap,
  type PluginSurface,
} from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import {
  installSkill,
  uninstallSkill,
  installFileAsset,
  uninstallFileAsset,
  InstallConflictError,
  AssetNotFoundError,
} from '../../install/installer.js';
import type { McpServerConfig } from '../../install/installer.js';
import { isFileAssetCategory } from '../../install/file-assets.js';
import { ClaudeJsonCorruptError } from '../../install/global-config.js';
import { installGlobalSkill, uninstallGlobalSkill } from '../../install/global-skills.js';
import { forgetInstalled, recordInstalled } from '../../install/install-ledger.js';
import { BUILTIN_MCP_SERVERS } from '../../install/builtin-mcp.js';
import {
  ensureArchitectureInstructions,
  removeArchitectureInstructions,
} from '../../install/architecture-instructions.js';
import { installPluginPack } from '../../install/plugin-install.js';
import { assetSurfaces } from '../../surfaces.js';
import { harnessParamOf, resolveProjectHarness } from '../project-harnesses.js';

interface InstallBody {
  category?: string;
  name?: string;
  sourceDir?: string;
  sourceFile?: string;
  mcpConfig?: McpServerConfig;
  /** 批量原始 JSON 信封（`mcpServers: { name: config }`）；与 name/mcpConfig 二选一。 */
  mcpServers?: Record<string, unknown>;
  /** 'project' (default) writes into the project; 'user' writes ~/.claude / ~/.codex. */
  scope?: ToolScope;
  /** 目标 harness。 */
  harness?: unknown;
  /** plugin 类别：无 manifest 包合成最小 plugin.json 用（版本/描述）。 */
  version?: string;
  description?: string;
}

/**
 * 这次装卸要不要项目路径：user 档落在 home 下、与项目无关（codex 的 MCP 也住
 * 用户级，插件则只有 user 档）——路由挂在 `/projects/:id/` 下只是形状，全局面
 * 没有项目时不该因为这个 id 先吃一记 404。
 */
function needsProjectPath(
  category: string | undefined,
  scope: string | undefined,
  harness: Harness | undefined,
): boolean {
  if (scope === 'user') return false;
  if (category === 'plugin') return false;
  // MCP 有没有项目档由 surface 答（claude/codex 有 project 档）。无 harness 上下文时
  // 交给 resolveProjectHarness 报 400，不先吃 404。
  if (category === 'mcp') {
    if (!harness) return false;
    return !!mcpSurfaceOf(harness)?.mcpScopes().includes('project');
  }
  return true;
}

/** 本次装卸目标的资产面；未注册的 harness → undefined（路由据此 400，不静默落 claude）。 */
function mcpSurfaceOf(harness: Harness | undefined) {
  if (!harness) return undefined;
  return assetSurfaces().find((s) => s.harness === harness);
}

async function hasArchitectureMcpInstalled(projectPath: string): Promise<boolean> {
  for (const surface of assetSurfaces()) {
    if (!surface.mcpScopes().includes('project')) continue;
    try {
      if ('weave-architecture' in (await surface.mcpRead('project', projectPath, homedir()))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** 源目录落在哪个库下面（按路径前缀认领；不属于任何库 → undefined，如 RPG 装的）。 */
function libraryIdOfSource(
  libraries: { id: number; path: string }[],
  sourceDir: string,
  dataRoot: string,
): number | undefined {
  return libraries.find((l) => {
    const root = path.isAbsolute(l.path) ? l.path : path.join(dataRoot, l.path);
    return sourceDir === root || sourceDir.startsWith(root + path.sep);
  })?.id;
}

/** Map installer errors to HTTP statuses (409 conflict / 404 missing / 400 bad). */
function sendInstallError(res: ServerResponse, e: unknown): void {
  if (e instanceof InstallConflictError) {
    res.statusCode = 409;
  } else if (e instanceof AssetNotFoundError) {
    res.statusCode = 404;
  } else if (e instanceof ClaudeJsonCorruptError) {
    res.statusCode = 500; // refuse to corrupt ~/.claude.json
  } else if (e instanceof CodexTomlCorruptError) {
    res.statusCode = 500; // refuse to corrupt ~/.codex/config.toml
  } else {
    res.statusCode = 400;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ error: e instanceof Error ? e.message : 'Install failed' }));
}

export async function handleMarketInstallRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  pluginSurfaceOf: (harness: Harness) => PluginSurface | null,
): Promise<boolean> {
  // --- install / uninstall assets (filesystem ops; SSE auto-refreshes the UI) ---
  const installMatch = pathname.match(/^\/projects\/(\d+)\/install$/);
  if (installMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(installMatch[1]));
    let body: InstallBody;
    try {
      body = JSON.parse(await readBody(req)) as InstallBody;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const hp = harnessParamOf(body);
    if (!hp.ok) {
      sendJson(res, 400, { error: hp.error });
      return true;
    }
    if (!project && needsProjectPath(body.category, body.scope, hp.harness)) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const resolved = await resolveProjectHarness(project?.path ?? null, hp.harness);
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return true;
    }
    const harness = resolved.harness;
    const projectPath = project?.path ?? '';
    try {
      if (body.category === 'skill') {
        if (!body.name || !body.sourceDir) {
          sendJson(res, 400, { error: 'Missing "name" or "sourceDir"' });
          return true;
        }
        if (body.scope === 'local') {
          sendJson(res, 400, { error: 'Skills have no "local" scope — use "project" or "user"' });
          return true;
        }
        // 库装的 skill 记来源库 id（孤儿清扫只清库装孤儿）；user 档无项目账本不记。
        const libraryId = body.scope === 'user' || !deps.libraries
          ? undefined
          : libraryIdOfSource(deps.libraries.list(), body.sourceDir, deps.libraries.dataRoot);
        const target =
          body.scope === 'user'
            ? await installGlobalSkill(body.sourceDir, body.name, harness)
            : await installSkill(projectPath, body.sourceDir, body.name, harness, libraryId);
        sendJson(res, 201, { category: 'skill', name: body.name, scope: body.scope ?? 'project', harness, path: target });
      } else if (body.category && isFileAssetCategory(body.category)) {
        if (!body.name || !body.sourceFile) {
          sendJson(res, 400, { error: 'Missing "name" or "sourceFile"' });
          return true;
        }
        if (body.scope === 'local') {
          sendJson(res, 400, { error: 'File assets have no "local" scope — use "project" or "user"' });
          return true;
        }
        const scope = body.scope ?? 'project';
        const target = await installFileAsset(
          projectPath,
          body.category,
          body.name,
          body.sourceFile,
          harness,
          scope,
        );
        sendJson(res, 201, { category: body.category, name: body.name, scope, harness, path: target });
      } else if (body.category === 'mcp') {
        const surface = mcpSurfaceOf(harness);
        if (!surface) {
          sendJson(res, 400, { error: `Harness "${harness}" has no asset surface` });
          return true;
        }
        const scopes = surface.mcpScopes();
        // 显式给了该 harness 没有的 scope → 400（没给 = 取它唯一的那个）。
        const scope = body.scope ?? scopes[0];
        if (!scope || !scopes.includes(scope)) {
          sendJson(res, 400, {
            error: `MCP servers for ${harness} are ${scopes.join('/')}-level only — scope "${body.scope}" is not available`,
          });
          return true;
        }
        let entries: Array<[string, McpServerConfig]>;
        try {
          if (body.mcpServers !== undefined) {
            if (body.name || body.mcpConfig) {
              sendJson(res, 400, { error: 'Use either "mcpServers" or "name"+"mcpConfig", not both' });
              return true;
            }
            entries = Object.entries(normalizeMcpServersMap(body.mcpServers));
          } else {
            if (!body.name || !body.mcpConfig) {
              sendJson(res, 400, { error: 'Missing "name" or "mcpConfig"' });
              return true;
            }
            const name = assertMcpServerName(body.name);
            entries = [[name, normalizeMcpServerConfig(body.mcpConfig)]];
          }
        } catch (e) {
          if (e instanceof McpConfigValidationError) {
            sendJson(res, 400, { error: e.message });
            return true;
          }
          throw e;
        }
        const existing = await surface.mcpRead(scope, projectPath, homedir());
        const conflicts = entries.map(([name]) => name).filter((name) => name in existing);
        if (conflicts.length > 0) {
          if (entries.length === 1) {
            throw new InstallConflictError(`MCP server "${conflicts[0]}" is already configured`);
          }
          sendJson(res, 409, {
            error: `MCP servers already configured: ${conflicts.join(', ')}`,
            conflicts,
          });
          return true;
        }
        for (const [name, config] of entries) {
          await surface.mcpWrite(scope, projectPath, homedir(), name, config);
          if (scope === 'project' && name === 'weave-architecture') {
            await ensureArchitectureInstructions(projectPath, harness);
          }
          // 安装台账挂在项目上：只有项目档有它（user 档是全局的，无项目可挂）。
          if (scope === 'project') {
            await recordInstalled(projectPath, { category: 'mcp', name, agent: harness });
          }
        }
        if (entries.length === 1) {
          sendJson(res, 201, { category: 'mcp', name: entries[0]![0], scope, harness });
        } else {
          sendJson(res, 201, { category: 'mcp', names: entries.map(([name]) => name), scope, harness });
        }
      } else if (body.category === 'plugin') {
        // user 档安装管理面（拍板 7-6 方案 A：先开 user 档安装，project/local 待
        // 可逆实验后开）。市场身份与 CLI 编排收在 installPluginPack 唯一处。
        if (!body.name || !body.sourceDir) {
          sendJson(res, 400, { error: 'Missing "name" or "sourceDir"' });
          return true;
        }
        if (body.scope && body.scope !== 'user') {
          sendJson(res, 400, { error: 'Plugin install currently only supports scope "user"' });
          return true;
        }
        const surface = pluginSurfaceOf(harness);
        if (!surface) {
          sendJson(res, 400, { error: `Harness "${harness}" has no plugin surface` });
          return true;
        }
        const info = await installPluginPack(surface, {
          dir: body.sourceDir,
          name: body.name,
          version: body.version,
          description: body.description,
        });
        deps.dataBus?.emit({ key: 'toolkit' });
        sendJson(res, 201, {
          category: 'plugin',
          key: info.key,
          scope: 'user',
          harness,
          alreadyInstalled: info.alreadyInstalled,
        });
      } else {
        sendJson(res, 400, { error: 'Invalid "category" (skill|mcp|plugin|command|agent|workflow|rule|output-style)' });
      }
      // 位置快照失效：市场行「已装 N 处」与滑条返显共用这一帧（watch 账异步落，
      // 装完的响应先回——帧到才返显）。
      deps.dataBus?.emit({ key: 'installations' });
    } catch (e) {
      sendInstallError(res, e);
    }
    return true;
  }
  // POST /projects/:id/mcp/builtin —— 按需安装 daemon 托管的内置 MCP（普通项目通用子集）。
  // 写项目档（不落本机令牌），认证用项目 Bearer token，路由按项目作用域；编排归
  // superagent 自动物化，不走这里。
  const builtinMcpMatch = pathname.match(/^\/projects\/(\d+)\/mcp\/builtin$/);
  if (builtinMcpMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(builtinMcpMatch[1]));
    let body: { name?: string; harness?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { name?: string; harness?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const builtin = BUILTIN_MCP_SERVERS.find((b) => b.name === body.name);
    if (!builtin) {
      sendJson(res, 404, { error: `Unknown built-in MCP server: ${body.name ?? ''}` });
      return true;
    }
    if (builtin.audience !== 'universal') {
      sendJson(res, 400, { error: `${builtin.name} is superagent-only (provisioned automatically)` });
      return true;
    }
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const hp = harnessParamOf(body);
    if (!hp.ok) {
      sendJson(res, 400, { error: hp.error });
      return true;
    }
    const resolved = await resolveProjectHarness(project.path, hp.harness);
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return true;
    }
    const harness = resolved.harness;
    const surface = mcpSurfaceOf(harness);
    if (!surface || !surface.mcpScopes().includes('project')) {
      sendJson(res, 400, { error: `MCP servers for ${harness} have no project scope` });
      return true;
    }
    const config: McpServerConfig = {
      type: 'http',
      url: `https://127.0.0.1:${deps.port}/api${builtin.path}`,
      headers: { authorization: `Bearer ${project.token}` },
    };
    try {
      await surface.mcpWrite('project', project.path, homedir(), builtin.name, config);
      if (builtin.name === 'weave-architecture') {
        await ensureArchitectureInstructions(project.path, harness);
      }
      if (surface.mcpEnableRead && surface.mcpEnableWrite) {
        await surface.mcpEnableWrite(project.path, builtin.name, 'enabled');
      }
      if (builtin.name === 'weave-architecture' && deps.toolkit) {
        try {
          await deps.toolkit.enable(project.id, 'weave-architecture');
          deps.dataBus?.emit({ key: 'toolkit' });
        } catch {
          /* companion skill is best-effort; MCP install still succeeds */
        }
      }
      sendJson(res, 201, { category: 'mcp', name: builtin.name, scope: 'project', harness });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Install failed' });
    }
    return true;
  }

  const uninstallMatch = pathname.match(/^\/projects\/(\d+)\/uninstall$/);
  if (uninstallMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(uninstallMatch[1]));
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
    if (!project && needsProjectPath(body.category, body.scope, hp.harness)) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const resolved = await resolveProjectHarness(project?.path ?? null, hp.harness);
    if (!resolved.ok) {
      sendJson(res, resolved.status, { error: resolved.error });
      return true;
    }
    const harness = resolved.harness;
    const projectPath = project?.path ?? '';
    try {
      if (body.category === 'skill') {
        if (!body.name) {
          sendJson(res, 400, { error: 'Missing "name"' });
          return true;
        }
        if (body.scope === 'user') await uninstallGlobalSkill(body.name, harness);
        else await uninstallSkill(projectPath, body.name, harness);
      } else if (body.category && isFileAssetCategory(body.category)) {
        if (!body.name) {
          sendJson(res, 400, { error: 'Missing "name"' });
          return true;
        }
        if (body.scope === 'local') {
          sendJson(res, 400, { error: 'File assets have no "local" scope — use "project" or "user"' });
          return true;
        }
        await uninstallFileAsset(
          projectPath,
          body.category,
          body.name,
          harness,
          body.scope ?? 'project',
        );
      } else if (body.category === 'mcp') {
        if (!body.name) {
          sendJson(res, 400, { error: 'Missing "name"' });
          return true;
        }
        const surface = mcpSurfaceOf(harness);
        if (!surface) {
          sendJson(res, 400, { error: `Harness "${harness}" has no asset surface` });
          return true;
        }
        const scopes = surface.mcpScopes();
        const scope = body.scope ?? scopes[0];
        if (!scope || !scopes.includes(scope)) {
          sendJson(res, 400, {
            error: `MCP servers for ${harness} are ${scopes.join('/')}-level only — scope "${body.scope}" is not available`,
          });
          return true;
        }
        if (!(await surface.mcpRemove(scope, projectPath, homedir(), body.name))) {
          sendInstallError(res, new AssetNotFoundError(`MCP server "${body.name}" is not configured`));
          return true;
        }
        if (scope === 'project') {
          await forgetInstalled(projectPath, { category: 'mcp', name: body.name, agent: harness });
          if (body.name === 'weave-architecture' && project && !(await hasArchitectureMcpInstalled(project.path))) {
            await removeArchitectureInstructions(project.path);
          }
        }
      } else {
        sendJson(res, 400, { error: 'Invalid "category" (skill|mcp|command|agent|workflow|rule|output-style)' });
        return true;
      }
      sendJson(res, 200, { ok: true });
      deps.dataBus?.emit({ key: 'installations' });
    } catch (e) {
      sendInstallError(res, e);
    }
    return true;
  }
  return false;
}
