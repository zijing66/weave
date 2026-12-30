import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readBody, sendJson } from '../http.js';
import { readMcpRows } from '../../install/mcp-rows.js';
import type { McpServerConfig } from '@weavecode/harness';
import { assetSurfaces } from '../../surfaces.js';
import { readGlobalSkillGroups } from '../../install/global-skills.js';
import { listGlobalFileAssets } from '../../install/global-file-assets.js';
import type { AssetAgent, AssetCategory } from '../../watch/types.js';
import { assertMcpServerName, McpConfigValidationError, normalizeMcpServerConfig } from '@weavecode/harness';
import { listMcpTools } from '../mcp/client.js';

/**
 * 跨项目安装位置聚合（市场弹层的「已装 N 处」唯一数据面）：
 *   GET /installations — 一次全量快照，扁平行，前端自行建索引与分组。
 *
 * 按需实时聚合（拍板）：遍历注册项目读 watch 缓存 + MCP 行 + toolkit，加全局
 * skill 组与机器级文件资产——全部是既有读取面，本路由只做编排。watch 缓存是
 * 最终一致语义（daemon 启动数秒内热起来），缺席（测试）时项目文件行为空、
 * 其余轴照常，不 503。
 */

/** 市场可装的类别（与 InstallCategory 同族 + plugin 包）。 */
export type InstallationKind =
  | 'skill'
  | 'mcp'
  | 'plugin'
  | 'command'
  | 'agent'
  | 'workflow'
  | 'rule'
  | 'output-style';

export interface InstallationRow {
  kind: InstallationKind;
  name: string;
  /** plugin 行的注册键 `name@market`（有则优先于 name 匹配）。 */
  key?: string;
  /** null = 全局（user 档，无项目可挂）。 */
  projectId: number | null;
  projectName: string | null;
  scope: 'project' | 'user';
  harness: AssetAgent;
}

/** watch 资产里可单装的文件类别（skill 走目录名提取、mcp/plugin 另有数据面）；
 *  值即 InstallationKind（Record 判据同时完成收窄）。 */
const FILE_KINDS: Partial<Record<AssetCategory, InstallationKind>> = {
  command: 'command',
  agent: 'agent',
  workflow: 'workflow',
  rule: 'rule',
  'output-style': 'output-style',
};

/** `<harness-root>/skills/<name>/` 形状 harness 无关（同 web 的 groupSkillRows）。 */
const SKILL_IN_REL = /^[^/]+\/skills\/([^/]+)\//;

/** 文件名去扩展（FileAssetTemplate.name 的口径 = file stem）。 */
function stemOf(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

/**
 * 安装位置聚合路由。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleInstallationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (pathname !== '/installations') return false;
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  const projects = deps.projects.list();
  const [globalSkills, globalFiles, ...perProject] = await Promise.all([
    readGlobalSkillGroups().catch(() => []),
    listGlobalFileAssets().catch(() => []),
    ...projects.map(async (project) => ({
      project,
      assets: deps.watch?.getAssets(project.path) ?? [],
      mcp: await readMcpRows(project.path).catch(() => []),
      toolkit: await deps.toolkit?.list(project.id).catch(() => null),
    })),
  ]);

  const rows: InstallationRow[] = [];
  // 行去重键 = kind/harness/名 + 落点。两处来源会重复：user 档行 N 个项目各读
  // 一遍结果相同；项目档 skill 行 watch 按文件展开（多文件 skill 目录产出 N 条
  // 同名 AssetEntry）——同一 (kind, 名, 落点) 只出一条。
  const seen = new Set<string>();
  const pushRow = (row: InstallationRow): void => {
    const dedup = `${row.kind}\0${row.harness}\0${row.key ?? row.name}\0${row.projectId}\0${row.scope}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    rows.push(row);
  };
  const userRow = (row: Omit<InstallationRow, 'projectId' | 'projectName'>): void => {
    pushRow({ ...row, projectId: null, projectName: null });
  };

  // ---- 全局轴：个人/插件 skill 组 + 机器级文件资产（skills 已被组覆盖，无重复）----
  for (const group of globalSkills) {
    for (const skill of group.skills) {
      userRow({ kind: 'skill', name: skill.name, scope: 'user', harness: group.harness });
    }
  }
  for (const entry of globalFiles) {
    const kind = FILE_KINDS[entry.category];
    if (!kind || !entry.harness) continue;
    userRow({ kind, name: stemOf(entry.relPath), scope: 'user', harness: entry.harness });
  }

  // ---- 项目轴：watch 文件资产 + MCP 行 + toolkit 包 ----
  for (const { project, assets, mcp, toolkit } of perProject) {
    const base = { projectId: project.id, projectName: project.name };
    for (const entry of assets) {
      if (!entry.harness) continue;
      const skill = entry.relPath.match(SKILL_IN_REL);
      if (skill) {
        pushRow({ ...base, kind: 'skill', name: skill[1]!, scope: 'project', harness: entry.harness });
      } else {
        const kind = FILE_KINDS[entry.category];
        if (!kind) continue;
        pushRow({
          ...base,
          kind,
          name: stemOf(entry.relPath),
          scope: 'project',
          harness: entry.harness,
        });
      }
    }
    for (const row of mcp) {
      if (row.builtin) continue; // 未装内置 MCP 的占位行不是安装事实
      if (row.scope === 'user') {
        userRow({ kind: 'mcp', name: row.key, scope: 'user', harness: row.harness });
      } else {
        pushRow({ ...base, kind: 'mcp', name: row.key, scope: 'project', harness: row.harness });
      }
    }
    for (const pack of toolkit?.packs ?? []) {
      // 插件包按项目启用（CC 包的全局安装是 enable 的前置，不是独立落点）：
      // 安装位置 = 该包在本项目 enabled 的项目档行。
      if (!pack.enabled) continue;
      const harness = pack.targets[0];
      if (!harness) continue;
      pushRow({
        ...base,
        kind: 'plugin',
        name: pack.name,
        key: pack.key ?? pack.name,
        scope: 'project',
        harness,
      });
    }
  }

  sendJson(res, 200, { installations: rows });
  return true;
}

/** MCP 共享行（市场弹层的「已托管项目实配」聚合行）。 */
export interface McpSharedRow {
  name: string;
  config: unknown;
  harness: AssetAgent;
  /** 来源项目（首个发现的；同名多项目并存时展示首个、聚合列表全带）。 */
  sourceProjectId: number;
  sourceProjectName: string;
  /** 同名实配还出现在哪些项目（含 source，展示用）。 */
  alsoIn: Array<{ projectId: number; projectName: string }>;
}

/**
 * MCP 跨项目共享聚合（2026-11-16 用户定案）：扫全部托管项目的 MCP 实配
 * （readMcpRows = 各 AssetSurface.mcpRead 按 scope 展平），按 (harness, 名字)
 * 去重聚合成行、标注来源项目。装到其他项目 = 写目标项目对应档配置
 * （POST /projects/:id/install category=mcp 复用既有链）。GET /mcp-shared。
 */
export async function handleMcpSharedRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (pathname !== '/mcp-shared') return false;
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  const projects = deps.projects.list();
  const perProject = await Promise.all(
    projects.map(async (project) => ({
      project,
      rows: await readMcpRows(project.path).catch(() => []),
    })),
  );

  const byKey = new Map<string, McpSharedRow>();
  for (const { project, rows } of perProject) {
    for (const row of rows) {
      if (row.builtin) continue;
      const config = row.detail;
      if (!config) continue;
      const key = `${row.harness}\0${row.key}`;
      const hit = byKey.get(key);
      if (hit) {
        if (!hit.alsoIn.some((a) => a.projectId === project.id)) {
          hit.alsoIn.push({ projectId: project.id, projectName: project.name });
        }
        continue;
      }
      byKey.set(key, {
        name: row.key,
        config,
        harness: row.harness,
        sourceProjectId: project.id,
        sourceProjectName: project.name,
        alsoIn: [],
      });
    }
  }

  const shared = [...byKey.values()].sort((a, b) =>
    a.harness.localeCompare(b.harness) || a.name.localeCompare(b.name),
  );
  // installScopes 随行下发（该 harness 的 MCP 面），web 的 slider 档位禁用不二次拉矩阵。
  const scopesByHarness = Object.fromEntries(
    assetSurfaces().map((s) => [s.harness, s.mcpScopes()]),
  );
  sendJson(res, 200, { shared, scopesByHarness });
  return true;
}

/** MCP 连接测试：按草稿配置短连接拉一次 tools/list，只回数量/工具名/耗时，不写盘。 */
export async function handleMcpTestRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (pathname !== '/mcp-test') return false;
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }
  let body: { name?: unknown; config?: unknown };
  try {
    body = JSON.parse(await readBody(req)) as typeof body;
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return true;
  }
  let name: string;
  let config: McpServerConfig;
  try {
    name = assertMcpServerName(body.name ?? 'mcp-test');
    config = normalizeMcpServerConfig(body.config);
  } catch (e) {
    if (e instanceof McpConfigValidationError) {
      sendJson(res, 400, { error: e.message });
      return true;
    }
    throw e;
  }
  const started = Date.now();
  try {
    const tools = await listMcpTools(name, config);
    sendJson(res, 200, {
      ok: true,
      toolCount: tools.length,
      toolNames: tools.map((t) => t.name),
      durationMs: Date.now() - started,
    });
  } catch (e) {
    sendJson(res, 200, {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      durationMs: Date.now() - started,
    });
  }
  return true;
}
