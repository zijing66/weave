import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { generateToken } from '../daemon/auth.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { OrchestrationRepository } from '../repositories/orchestrations.js';
import { projectKey } from '../repositories/projects.js';
import { getAuthPath, getRpgHandbookRoot, getRpgRolesRoot, getSuperagentRoot, dataRoots } from '../db/paths.js';
import { backupHandbook, hasHandbookBackup, handbookBackupRoot, restoreHandbook } from './handbook-survival.js';
import { WEAVE_VERSION } from '../version.js';
import { readDaemonState } from '../daemon/state.js';
import type { McpServerConfig } from '@weavecode/harness';
import { generateHookHandler } from '@weavecode/harness';
import { generateSettingsJson, mergeSettingsJson } from '@weavecode/harness';
import {
  DEFAULT_HOOKS,
  HARNESS_DIRS,
  HARNESS_INSTRUCTION_FILES,
  type Harness,
  type InitComponents,
  type PlatformInfo,
} from '@weavecode/core';
import { RpgRoleRepository, archetypeBaseline, type Hexagon, type RpgRoleRow } from './roles.js';
import { ROLE_MANIFEST_KEY, readRoleManifest, type RoleManifest } from './role-plugin.js';
import { BUILTIN_ROLE_TEMPLATES, COORDINATOR_PERSONA, COORDINATOR_SKILLS, handbookPersonaSection } from '../install/role-manifests.js';
import { BUILTIN_MCP_SERVERS } from '../install/builtin-mcp.js';
import { generateStatuslineScript } from '../statusline/generator.js';
import { readStatuslineConfig } from '../statusline/manager.js';
import { projectHarnessIdsSync } from '../daemon/project-harnesses.js';
import { assetSurfaceFor } from '../surfaces.js';

/** 协调者仓的 harness（无 config.yaml 的老项目回落注册表首个，与 projectHarnessIds 同一判据）。 */
function coordinatorHarness(dir: string): Harness {
  return projectHarnessIdsSync(dir)[0]!;
}

/** 协调者仓的项目指令文件名（CLAUDE.md / AGENTS.md 由 core 表派生）。 */
function coordinatorInstructionFile(dir: string): string {
  return HARNESS_INSTRUCTION_FILES[coordinatorHarness(dir)][0];
}

/**
 * 角色 provisioning（RPG 稿 §三 / RPG-1）：建角色 = 建角色仓库（独立 project）+
 * 登记进全局注册表 + RPG 域登记行。**仓库落盘是文件层**（默认
 * `<data>/rpg/roles/<role>/`，settings `rpg.rolesRoot` 可自定义根）；角色属性
 * （skill / MCP = agent 启动自己读的项目文件）写进仓库目录——协议无关，不读
 * ACP / 终端细节。
 *
 * 写侧恒走既有域的单点实现（`ProjectRepository.register` 与 `weave init`/
 * `weave scan` 的注册同一份；token 生成同 `auth.generateToken`）——门面零新裁决。
 * 复用角色 = 已注册项目直接入队（不重建）。
 */

export interface ProvisionDeps {
  projects: ProjectRepository;
  roles: RpgRoleRepository;
  /** 角色仓库根（缺省 `<data>/rpg/roles/`；测试注入临时目录）。 */
  rolesRoot?: string;
  /** 测试注入缝：内置 MCP 的 daemon 端口与本机令牌（缺省读 daemon state + auth.json）。 */
  mcpEndpoint?: { port: number; token: string | null };
  /** 编排仓储（可选）：随脚手架物化出厂示例编排（记忆出口节点演示，停用态）。 */
  orchestrations?: Pick<OrchestrationRepository, 'insert' | 'list'>;
  /** 测试注入缝：顶替出厂内容指纹（模拟出厂源文本变了）。 */
  factoryFingerprint?: string;
}

// ---- 内建仓库项目档 MCP + 托管 ignore（E4 验收⑥）----

/**
 * 内建仓库的 `.mcp.json`：内置服务按 Streamable HTTP 形态写进项目档——
 * url 用 daemon 当前端口（安装面 mcp-rows 同口径），令牌进 `x-weave-local` 头
 * （值读 `<local>/auth.json`，与 market 路由装 user 档时的既有取数一致）。
 * `projectToken` 给定时，weave-notify 额外带 `authorization: Bearer <项目token>`
 * ——发送组经它解析会话/项目级联归属（REST 三分闸判，控制组非 superagent 403）。
 * 幂等合并：已有的键不覆盖（用户的），只补缺的服务键。
 */
async function ensureBuiltinMcp(
  dir: string,
  endpoint?: ProvisionDeps['mcpEndpoint'],
  projectToken?: string,
): Promise<void> {
  const port = endpoint?.port ?? readDaemonState()?.port ?? 6420;
  let token = endpoint?.token ?? null;
  if (token == null) {
    try {
      const auth = JSON.parse(await readFile(getAuthPath(), 'utf-8')) as { localToken?: unknown };
      token = typeof auth.localToken === 'string' ? auth.localToken : null;
    } catch {
      token = null;
    }
  }
  const file = path.join(dir, '.mcp.json');
  let json: { mcpServers?: Record<string, unknown> };
  try {
    json = JSON.parse(await readFile(file, 'utf-8')) as { mcpServers?: Record<string, unknown> };
    if (json == null || typeof json !== 'object' || Array.isArray(json)) json = {};
  } catch {
    json = {};
  }
  const servers = { ...(json.mcpServers ?? {}) };
  for (const builtin of BUILTIN_MCP_SERVERS) {
    if (builtin.name in servers) continue;
    const config: McpServerConfig = {
      type: 'http',
      url: `https://127.0.0.1:${port}/api${builtin.path}`,
      ...(token ? { headers: { 'x-weave-local': token } } : {}),
      ...(builtin.name === 'weave-notify' && projectToken
        ? { headers: { ...(token ? { 'x-weave-local': token } : {}), authorization: `Bearer ${projectToken}` } }
        : {}),
    };
    servers[builtin.name] = config;
  }
  if (Object.keys(servers).length > 0) json.mcpServers = servers;
  const next = `${JSON.stringify(json, null, 2)}\n`;
  if ((await readFile(file, 'utf-8').catch(() => null)) !== next) await writeFile(file, next, 'utf-8');
}

/** weave 写进内建仓库的机器本地文件：带本机凭据或纯运行期产物，永不进版本历史。 */
const LOCAL_ONLY_IGNORES = [
  '.mcp.json',
  '.weave/token',
  'scheduled_tasks.lock',
  '__pycache__/',
  '*.pyc',
  '.playwright-cli/',
] as const;

const CAPTURE_COMPONENTS: InitComponents = {
  settings: true,
  skills: false,
  commands: false,
  agents: false,
  helpers: true,
  mcp: false,
  claudeMd: false,
  agentsMd: false,
};

const COORDINATOR_README =
  '# 超级代理仓库（上帝）\n\nteams/ 团队声明 · agents/roles/ 内置角色插件 · agents/handbook/ 手法库 · playbooks/ 任务剧本 · state/ 运行素材 · projects/ 主项目管理（projects/<项目>/<会话>/ 收各项目所有会话的全局产物）\n';

/**
 * 出厂内容指纹：weave 版本 + 全部出厂源文本的摘要。同一版本的正式包指纹恒定；
 * 开发模式（`tsx watch`）下版本号不动而源码在改——人设、skill、角色模板、采集
 * 脚本任一处改了指纹就变，daemon 重启即落进活仓，不必手动点更新。
 */
function computeFactoryFingerprint(): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        WEAVE_VERSION,
        COORDINATOR_PERSONA,
        COORDINATOR_SKILLS.map((s) => [s.name, s.body]),
        BUILTIN_ROLE_TEMPLATES,
        COORDINATOR_README,
        generateHookHandler(WEAVE_VERSION),
        generateSettingsJson({
          components: CAPTURE_COMPONENTS,
          hooks: DEFAULT_HOOKS,
          platform: { os: 'linux', arch: 'x64', nodeVersion: '', shell: 'sh', homeDir: '', configDir: '' },
          helpersDir: '<helpers>',
        }),
        BUILTIN_MCP_SERVERS.map((s) => [s.name, s.path]),
        LOCAL_ONLY_IGNORES,
      ]),
    )
    .digest('hex');
}

const FACTORY_FINGERPRINT = computeFactoryFingerprint();

/**
 * 原子写：先写同目录临时文件再 rename 顶替。仓里随时有会话在读配置与采集脚本，
 * 不能让它们读到写了一半的文件。rename 失败重试一拍——Windows 上杀软/索引器
 * 可能正占着刚落盘的临时文件。
 */
async function writeFileAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, content, 'utf-8');
  try {
    await rename(tmp, file);
  } catch (first) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      await rename(tmp, file);
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      throw first;
    }
  }
}

/**
 * 托管 `.gitignore`：把机器本地文件挡在版本历史外。只追加缺的行、不覆写用户内容
 * （全部已在 = no-op；没有文件 = 创建）。
 */
async function ensureGitignore(dir: string): Promise<void> {
  const file = path.join(dir, '.gitignore');
  let existing = '';
  try {
    existing = await readFile(file, 'utf-8');
  } catch {
    /* 无文件 = 新建 */
  }
  const lines = existing.split(/\r?\n/);
  const missing = LOCAL_ONLY_IGNORES.filter((i) => !lines.some((l) => l.trim() === i));
  if (missing.length === 0) return;
  const head = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
  await writeFile(file, head + missing.join('\n') + '\n', 'utf-8');
}

/**
 * 内建仓的项目档采集安装（幂等）：hook-handler 脚本 + 项目 settings.json
 * 的 weave 采集组。与 `weave init` 同源——组形（`captureHookGroup`）、脚本正文
 * （`generateHookHandler`）、settings 合并（`mergeSettingsJson`）全部出自 harness
 * 单源，这里只做编排。statusline 脚本与普通仓同一套（2026-11-16 裁决：对话页
 * 底条只读渲染脚本的 git 缓存、不做第二份探测——不装脚本底条连 git 块都没有，
 * 当初「对话页有它即可」的前提不成立）。
 */
async function ensureProjectCapture(dir: string): Promise<void> {
  const harness = coordinatorHarness(dir);
  const projectDir = path.join(dir, HARNESS_DIRS[harness].projectDir);
  const helpersDir = path.join(projectDir, 'helpers');
  await mkdir(helpersDir, { recursive: true });
  await writeFileAtomic(
    path.join(helpersDir, 'hook-handler.cjs'),
    generateHookHandler(WEAVE_VERSION, harness),
  );
  const file = path.join(projectDir, 'settings.json');
  let existing: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(file, 'utf-8')) as unknown;
    if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    /* 缺文件/坏文件 = 新建 */
  }
  const platform: PlatformInfo = {
    os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    nodeVersion: process.version,
    shell: process.platform === 'win32' ? 'powershell' : 'sh',
    homeDir: homedir(),
    configDir: homedir(),
  };
  const generated = generateSettingsJson({
    components: CAPTURE_COMPONENTS,
    hooks: DEFAULT_HOOKS,
    platform,
    helpersDir,
  });
  const merged = mergeSettingsJson(existing, generated);
  // statusline 脚本与普通仓同一套：读生效配置（出厂仓无本地档 = 跟随全局模板）
  // 生成落盘；mergeSettingsJson 生成的 statusLine 键指向它，保留不摘——对话页
  // 底条的 git 块只读渲染脚本写的缓存（单源，不二探），不装脚本 = 底条缺席。
  const statusline = generateStatuslineScript(await readStatuslineConfig(dir));
  await writeFileAtomic(path.join(helpersDir, 'statusline.cjs'), statusline);
  await writeFileAtomic(file, `${JSON.stringify(merged, null, 2)}\n`);
}

export type ProvisionRoleResult =
  | {
      ok: true;
      role: {
        id: number;
        projectId: number;
        name: string;
        path: string;
        archetype: string | null;
        gender: RpgRoleRow['gender'];
        appearanceSeed: RpgRoleRow['appearanceSeed'];
        /** true = 复用既有项目（未重建仓库）；false = 新建。 */
        reused: boolean;
      };
    }
  | { ok: false; status: 400 | 409; error: string };

const ROLE_NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * 建角色（项目 + 登记 + RPG 行）。同名已注册项目 = 复用（`reused:true`）——
 * 「复用角色 = 已注册项目直接入队（不重建）」；该路径不写人设（仓库是用户的）。
 */
export async function provisionRole(
  deps: ProvisionDeps,
  input: {
    name: string;
    archetype?: string;
    persona?: string;
    hexagon?: Hexagon;
    gender?: RpgRoleRow['gender'];
    appearanceSeed?: number;
    /** 默认装备清单（来自角色插件 manifest 或调用方显式给；逐项落占位声明文件）。 */
    manifest?: RoleManifest;
  },
): Promise<ProvisionRoleResult> {
  const name = input.name.trim();
  if (!ROLE_NAME_RE.test(name)) {
    return { ok: false, status: 400, error: 'Role name must be kebab-case (a-z 0-9 -)' };
  }
  const root = deps.rolesRoot ?? getRpgRolesRoot();
  const dir = path.join(root, name);
  const existing = deps.projects.getByPath(dir);
  if (existing) {
    // 复用：项目已注册即直接入队，RPG 行缺则补（登记不重建）。
    const role =
      deps.roles.getByProjectId(existing.id) ??
      deps.roles.create({ projectId: existing.id, name, archetype: input.archetype ?? null });
    return {
      ok: true,
      role: {
        id: role.id,
        projectId: existing.id,
        name,
        path: existing.path,
        archetype: role.archetype,
        gender: role.gender,
        appearanceSeed: role.appearanceSeed,
        reused: true,
      },
    };
  }
  try {
    await stat(dir);
    return { ok: false, status: 409, error: `Directory exists but is not registered: ${dir}` };
  } catch {
    /* 不存在 = 正常新建路径 */
  }
  await mkdir(path.join(dir, '.weave'), { recursive: true });
  // 角色属性是文件层的：人设进仓库（agent 启动自己读），默认装备清单落声明文件
  // （修炼/换装动词消费；这里只声明，安装动作仍走既有安装 API）。
  if (input.persona) {
    await writeFile(path.join(dir, coordinatorInstructionFile(dir)), input.persona + '\n', 'utf-8');
  }
  // 内置 MCP 收口（E4 验收⑥）：编排/协调链的消费者只有角色仓库的会话——全集写
  // 项目档（token 不进版本历史），任意项目不再每会话背一万+ token 的 schema 税。
  // 项目 token 先生成再写档：weave-notify 的 authorization 头要它（发送组级联归属）。
  const projectToken = generateToken();
  await ensureBuiltinMcp(dir, deps.mcpEndpoint, projectToken).catch(() => {});
  await ensureGitignore(dir).catch(() => {});
  // 项目注册 = 既有域唯一实现（与 weave init/scan 同一份 registerProject 的仓储层）；
  // hidden = 起源头标记内建仓库（GET /projects 原样带出，过滤在 web 消费点）。
  const row = deps.projects.register({ path: dir, name, token: projectToken, source: 'init', hidden: true });
  const role = deps.roles.create({
    projectId: row.id,
    name,
    archetype: input.archetype ?? null,
    persona: input.persona ?? null,
    hexagon: input.hexagon ?? archetypeBaseline(input.archetype),
    ...(input.gender !== undefined ? { gender: input.gender } : {}),
    ...(input.appearanceSeed !== undefined ? { appearanceSeed: input.appearanceSeed } : {}),
  });
  // 外貌/性别元数据随装备声明落 role.json（agent 读自己档案的同一份文件）。
  await writeFile(
    path.join(dir, '.weave', 'role.json'),
    JSON.stringify(
      {
        skills: input.manifest?.skills ?? [],
        mcp: input.manifest?.mcp ?? [],
        plugins: input.manifest?.plugins ?? [],
        gender: role.gender,
        appearanceSeed: role.appearanceSeed,
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );
  return {
    ok: true,
    role: {
      id: role.id,
      projectId: row.id,
      name,
      path: row.path,
      archetype: role.archetype,
      gender: role.gender,
      appearanceSeed: role.appearanceSeed,
      reused: false,
    },
  };
}

// ---- 协调者仓库脚手架（RPG 稿 §四）----

/**
 * 协调者目录结构（teams / playbooks / state 在根——协调工作面；agents/ 收游戏
 * 资产（roles + handbook，2026-11-13 用户裁决）；projects/ 收主项目管理目录）。
 * 协调者 = 普通 weave 会话，没有专属运行时——这里只生成仓库骨架 + README。
 */
export const COORDINATOR_DIRS = ['teams', 'playbooks', 'state', 'agents', 'projects'] as const;

export interface ScaffoldCoordinatorResult {
  ok: true;
  path: string;
  created: string[];
  /** 本次（重）物化进 agents/roles/ 的内置角色模板清单；本次不到更新条件 = 空。 */
  rolesSeeded: string[];
  /** 本次（重）物化进项目 skills 根的出厂 skill 清单；本次不到更新条件 = 空。 */
  skillsSeeded: string[];
  reused: boolean;
  /** 出厂内容没更新成（写盘中途失败）：前端据此出「更新出厂内容」按钮供手动重试，
   *  下一次 daemon 启动也会接着更新。 */
  factoryOutdated?: boolean;
}

/**
 * 出厂内容落地记录（超级代理项目行的 `meta.factoryStamp`）。记在库里而不只记
 * 文件：仓里的文件 superagent 会话改得到、git 也回退得了，只信文件会把「已经
 * 更新过」判丢。
 */
interface FactoryStamp {
  version: string;
  fingerprint: string;
  appliedAt: string;
}

/** 出厂物化版本戳（`<dir>/.weave/scaffold-version`）：仓侧的对证——库里的记录
 *  与它对不上（仓被回退/手工删除、库是从备份恢复的）就再更新一遍。**写入
 *  `initVersion` 键**（与 `weave init` 的 `.weave/config.yaml` 同字段）——版本滞后
 *  提醒（detectInitVersionLag）读的就是这个口径。 */
const SCAFFOLD_STAMP_FILE = 'scaffold-version';
/** 兼容读：无 `initVersion` 键的旧 stamp 整行就是版本号（旧格式第一行 = 版本）。 */
export async function readFactoryStamp(dir: string): Promise<string | null> {
  try {
    const raw = (await readFile(path.join(dir, '.weave', SCAFFOLD_STAMP_FILE), 'utf-8')).trim();
    const m = /^initVersion:\s*(\S+)$/m.exec(raw);
    return m ? m[1]! : raw;
  } catch {
    return null;
  }
}

function appliedStampOf(projects: ProjectRepository, dir: string): FactoryStamp | null {
  const row = projects.getByPath(dir);
  const raw = (row && projects.getMeta(row.id)?.factoryStamp) as Partial<FactoryStamp> | undefined;
  return typeof raw?.version === 'string' && typeof raw.fingerprint === 'string'
    ? { version: raw.version, fingerprint: raw.fingerprint, appliedAt: raw.appliedAt ?? '' }
    : null;
}

const fingerprintOf = (deps: Pick<ProvisionDeps, 'factoryFingerprint'>): string =>
  deps.factoryFingerprint ?? FACTORY_FINGERPRINT;

/** 出厂内容是否待更新（脚手架与 `factory-status` 同一份判据）。 */
async function needsFactoryApply(
  applied: FactoryStamp | null,
  dir: string,
  fingerprint: string,
): Promise<boolean> {
  return (
    applied === null ||
    applied.version !== WEAVE_VERSION ||
    applied.fingerprint !== fingerprint ||
    (await readFactoryStamp(dir)) !== applied.version
  );
}

export interface FactoryStatus {
  /** 出厂内容待更新。daemon 启动会自动更新；没更新成才留在项目卡上等手动重试。 */
  outdated: boolean;
  /** 最近一次落地的记录（从未落地 = null）。 */
  applied: FactoryStamp | null;
}

/** 出厂内容当前是否待更新（只读）。 */
export async function factoryStatusOf(
  deps: Pick<ProvisionDeps, 'projects' | 'factoryFingerprint'>,
  root?: string,
): Promise<FactoryStatus> {
  const dir = projectKey(root ?? defaultSuperagentRoot());
  // 启动脚手架正在更新时等它更新完再答，免得这一拍答「待更新」、下一拍就被推翻。
  await (inflight.get(dir) ?? Promise.resolve()).catch(() => undefined);
  const applied = appliedStampOf(deps.projects, dir);
  return {
    outdated: await needsFactoryApply(applied, dir, fingerprintOf(deps)),
    applied,
  };
}

const inflight = new Map<string, Promise<ScaffoldCoordinatorResult>>();

/**
 * 超级代理仓根的缺省落点（真实数据目录）。**测试进程里不带根调用一律拒绝**：往
 * 真实仓跑脚手架会改写里面的文件——2026-12-09、2026-12-14 两度把活实例的
 * `.weave/token` 换成了测试库的新值，该项目的 hook 事件从此整项目不入库
 * （盘上令牌已有的保护没拦住第二次）。
 */
function defaultSuperagentRoot(): string {
  if (process.env.VITEST) {
    throw new Error('refusing to use the real superagent root inside vitest — pass an isolated root');
  }
  return getSuperagentRoot();
}

/**
 * 建/刷新「超级代理项目」（原协调者仓，2026-11-11 用户裁决升格：上帝 =
 * coordinator）：目录骨架 + 出厂文件物化 + 项目注册（superagent 置顶常驻）。
 * singleton（同根复用即刷新）。
 *
 * **出厂内容什么时候更新（2026-12-15 用户裁决，推翻 11-13 的「升级后不自动
 * 重写」）**：首装、weave 升级、出厂源文本变了（开发模式）或仓与库里的记录对
 * 不上——daemon 启动跑到本函数时自动重写一遍出厂文件；其余启动一概不写。用户
 * 自建的任何其他文件不碰。带 `force` = 无条件重写（项目卡按钮，更新没成功时的
 * 手动重试）。
 *
 * git 化（2026-11-13 裁决）：仓无 `.git` 时 `git init` + 首次全量提交（内置仓
 * 默认提交，用户在 IDE 里看 diff 也能回退）。已有仓里 weave 只做两件事
 * （2026-12-15 裁决）：把仍被跟踪的 `.weave/token` 移出版本库；更新出厂文件后
 * 只提交出厂文件。其余提交归 superagent 会话（`COORDINATOR_PERSONA` 的
 * 「仓库提交纪律」）。
 * root 缺省 = `<data>/superagent/weave`（getSuperagentRoot，2026-11-11 裁决：
 * 不挂 rpg 域——weave 出厂项目，不是游戏资产）。
 */
export async function scaffoldCoordinator(
  deps: ProvisionDeps,
  root?: string,
  opts?: { force?: boolean },
): Promise<ScaffoldCoordinatorResult> {
  const dir = projectKey(root ?? defaultSuperagentRoot());
  // 同一仓同时只跑一趟：daemon 启动、项目卡按钮、别的路由撞在一起时共用同一趟
  // （force 排在它后面再跑），不让两趟同时写同一批文件。
  const running = inflight.get(dir);
  if (running && opts?.force !== true) return running;
  const run = (running ?? Promise.resolve(null))
    .catch(() => null)
    .then(() => runScaffold(deps, dir, opts));
  inflight.set(dir, run);
  const settle = (): void => {
    if (inflight.get(dir) === run) inflight.delete(dir);
  };
  run.then(settle, settle);
  return run;
}

async function runScaffold(
  deps: ProvisionDeps,
  dir: string,
  opts?: { force?: boolean },
): Promise<ScaffoldCoordinatorResult> {
  const created: string[] = [];
  const rolesSeeded: string[] = [];
  const skillsSeeded: string[] = [];
  const existing = deps.projects.getByPath(dir);
  const fingerprint = fingerprintOf(deps);
  // 首装 = 仓里还没有版本戳（手法库备份也按它恢复）。
  const stamp = await readFactoryStamp(dir);
  const firstInstall = stamp === null;
  const apply =
    opts?.force === true ||
    (await needsFactoryApply(appliedStampOf(deps.projects, dir), dir, fingerprint));
  let applyFailed = false;
  // 出厂文件的写入逐个兜住：任一处写不成就记下，版本戳与库里的记录都不前移。
  const attempt = (write: Promise<unknown>): Promise<boolean> =>
    write.then(
      () => true,
      () => {
        applyFailed = true;
        return false;
      },
    );
  // 旧布局搬迁（2026-11-13）：roles/handbook 从仓根整档 rename 进 agents/（rename
  // 从不删；目标已在则逐项并入——目标往往已被出厂模板占住，整档 rename 会把
  // 存量角色留在根下成孤儿）。逐项 rename 失败就留下原样，只有搬空（目录已空）
  // 才删壳——绝不静默吞用户内容。
  for (const [legacy, target] of [
    ['roles', path.join(dir, 'agents', 'roles')],
    ['handbook', path.join(dir, 'agents', 'handbook')],
  ] as const) {
    const from = path.join(dir, legacy);
    try {
      await stat(from);
      try {
        await stat(target);
        // 目标已在（多半被出厂模板占住）：无同名 → rename；目标已占且源是出厂
        // 模板（无 .weave 标记 = 非用户角色仓，内容与刚重物化的目标同源）→ 删
        // 源；用户角色仓（有 .weave）目标被占时留在原地，绝不删。
        for (const entry of await readdir(from).catch(() => [] as string[])) {
          const src = path.join(from, entry);
          const dst = path.join(target, entry);
          if (!(await stat(dst).then(() => true, () => false))) {
            await rename(src, dst).catch(() => {});
            continue;
          }
          if (legacy === 'roles') {
            const isUserRole = await stat(path.join(src, '.weave')).then(() => true, () => false);
            if (!isUserRole) await rm(src, { recursive: true, force: true }).catch(() => {});
          }
        }
        // 搬空（或只剩已并入的出厂模板）才删壳。
        if ((await readdir(from).catch(() => ['x'])).length === 0) {
          await rm(from, { force: true }).catch(() => {});
        }
      } catch {
        await mkdir(path.dirname(target), { recursive: true });
        await rename(from, target).catch(() => {});
      }
    } catch {
      /* 旧目录不存在 = 新装或已迁 */
    }
  }
  for (const sub of COORDINATOR_DIRS) {
    const target = path.join(dir, sub);
    try {
      await mkdir(target, { recursive: true });
      created.push(sub);
    } catch {
      /* 已存在 = no-op */
    }
  }
  if (apply) {
    for (const tpl of BUILTIN_ROLE_TEMPLATES) {
      const roleDir = path.join(dir, 'agents', 'roles', tpl.id);
      // 目录被同名用户角色仓占住（2026-11-11 起角色仓与模板同层）：整条让位——
      // 不 rm 也不写 manifest。
      if (await stat(path.join(roleDir, '.weave')).then(() => true, () => false)) continue;
      // 清掉旧模板目录重建（拿到这里的一定不是用户角色仓）。
      if (
        await attempt(
          rm(roleDir, { recursive: true, force: true })
            .then(() => mkdir(roleDir, { recursive: true }))
            .then(() =>
              writeFileAtomic(
                path.join(roleDir, 'weave-plugin.json'),
                JSON.stringify(
                  {
                    manifestVersion: 1,
                    id: tpl.id,
                    name: tpl.name,
                    version: WEAVE_VERSION,
                    description: `内置角色插件：${tpl.name}（基础七型）`,
                    [ROLE_MANIFEST_KEY]: tpl.role,
                  },
                  null,
                  2,
                ) + '\n',
              ),
            ),
        )
      ) {
        rolesSeeded.push(tpl.id);
      }
    }
    // MPU 三枚出厂 skill（G6：督导/破局/降级）物化进项目 skills 根——协调者分身
    // （本仓普通会话）即可用；与角色仓库形态同构，分身出征直接声明进 role.json
    // 走 installKit。
    const skillsRoot = assetSurfaceFor(coordinatorHarness(dir)).projectSkillsRoots()[0]!;
    for (const skill of COORDINATOR_SKILLS) {
      const skillDir = path.join(dir, ...skillsRoot.split('/'), skill.name);
      if (
        await attempt(
          rm(skillDir, { recursive: true, force: true })
            .then(() => mkdir(skillDir, { recursive: true }))
            .then(() => writeFileAtomic(path.join(skillDir, 'SKILL.md'), skill.body)),
        )
      ) {
        skillsSeeded.push(skill.name);
      }
    }
  }
  // superagent 注册/升格：新注册走 hidden:false + superagent:true；存量行
  // （旧库 hidden:1）由 register 的 MAX + markSuperagent 翻正——升格是幂等的。
  // token 复用本库既有值（与 dashboard 注册同款语义）：另一台 daemon 对着同一个
  // 超级代理仓跑 scaffold（测试/双机）时，各自 generate 的值一旦落盘就把活实例
  // 的采集凭据拐走——hook 全断（2026-12-09 实测：E2E 测试 daemon 三轮 scaffold
  // 把 .weave/token 换成测试库的新值，超级代理会话从 11:04Z 起事件全丢）。
  const row = deps.projects.register({
    path: dir,
    name: 'weave',
    token: existing?.token ?? generateToken(),
    source: 'init',
    superagent: true,
  });
  if (row.hidden || !row.superagent) deps.projects.markSuperagent(row.id);
  // 存量行还顶着出厂名 coordinator（register 幂等不刷名字）：翻正成 weave——
  // 用户已自己改过名的不动（出厂名才是 coordinator）。
  if (row.name === 'coordinator') deps.projects.rename(row.id, 'weave');
  // 出厂示例编排（记忆出口演示）：只在给了编排仓储时物化；同名即用户资产，
  // 永不覆盖。**它只是演示记忆出口长什么样，不是写入落点**——记忆出口写的是
  // 编排挂靠项目自己的记忆文件（2026-11-12 用户裁决：每项目各一份）。
  if (deps.orchestrations) {
    await ensureExampleOrchestration(deps.orchestrations, row.id).catch(() => {});
  }
  await ensureBuiltinMcp(dir, deps.mcpEndpoint, row.token).catch(() => {});
  await ensureGitignore(dir).catch(() => {});
  // 采集面：出厂仓不装 hooks 的话，里面起的会话对 weave 完全不可见（无
  // SessionStart ⇒ 无会话行——用户在列表里找不到自己刚开的会话）。装法与
  // `weave init` 同源（组形/命令表示法/脚本正文都出自 harness 单源）。
  if (apply) await attempt(ensureProjectCapture(dir));
  // 手法库跨重装存活：首装检测到备份快照（local/handbook-backup/）即合并恢复
  // （同名巩固新者胜、createdAt 保留原值）；随后把当前态重新快照（首装前手动
  // learn 的零星条目也进快照）。恢复/备份失败不挡脚手架。
  await (async () => {
    const handbookRoot = getRpgHandbookRoot();
    const backupRoot = handbookBackupRoot(dataRoots().local);
    try {
      if (firstInstall && (await hasHandbookBackup(backupRoot))) {
        await restoreHandbook(handbookRoot, backupRoot);
      }
      await backupHandbook(handbookRoot, backupRoot);
    } catch {
      /* 存活机制尽力而为 */
    }
  })();
  if (apply) {
    await attempt(
      writeFileAtomic(
        path.join(dir, coordinatorInstructionFile(dir)),
        COORDINATOR_PERSONA + handbookPersonaSection(getRpgHandbookRoot()),
      ),
    );
    await attempt(writeFileAtomic(path.join(dir, 'README.md'), COORDINATOR_README));
  }
  await mkdir(path.join(dir, '.weave'), { recursive: true });
  // hook-handler 靠 `.weave/token` 定位采集落点（缺它 = 事件全丢，会话不可见）；
  // 可重放凭据 0600。盘上已有就绝不重写——token 是注册身份不是出厂内容，
  // 谁都不能靠重跑 scaffold 换掉它（换了 = 别的 weave 实例的 hook 全断）。
  const tokenPath = path.join(dir, '.weave', 'token');
  const tokenOnDisk = await readFile(tokenPath, 'utf-8').then((t) => t.trim() !== '', () => false);
  if (!tokenOnDisk) {
    await writeFile(tokenPath, `${row.token}\n`, { encoding: 'utf-8', mode: 0o600 }).catch(() => {
      /* 写不进不挡脚手架 */
    });
  }
  // 记录最后落：出厂文件全部写成才前移版本戳与库里的记录——中途失败就停在
  // 「待更新」，下一次 daemon 启动接着写。
  if (apply && !applyFailed) {
    const stamped = await attempt(
      writeFileAtomic(
        path.join(dir, '.weave', SCAFFOLD_STAMP_FILE),
        `initVersion: ${WEAVE_VERSION}\n`,
      ),
    );
    if (stamped) {
      try {
        deps.projects.setMeta(row.id, {
          factoryStamp: {
            version: WEAVE_VERSION,
            fingerprint,
            appliedAt: new Date().toISOString(),
          },
        });
      } catch {
        applyFailed = true;
      }
    }
  }
  // git 化（2026-11-13 用户裁决）：内置仓默认进版本管理——无 .git 时 init +
  // 全量首提交（出厂内容此后可 diff 可回退）。已有仓的提交节奏归 superagent
  // （2026-12-15 裁决，COORDINATOR_PERSONA 载明），weave 只动 ensureGitRepo 里那两处。
  await ensureGitRepo(dir, apply && !applyFailed).catch(() => {});
  void existing; // 存量与否只影响 reused 报告；升格路径已由 register+mark 收敛
  return {
    ok: true,
    path: projectKey(dir),
    created,
    rolesSeeded,
    skillsSeeded,
    reused: existing != null,
    ...(applyFailed ? { factoryOutdated: true } : {}),
  };
}

/**
 * 内置仓 git 化：无 `.git` 时 `git init` + `add -A` + 首次提交（首装时仓里只有
 * 出厂内容，机器本地文件已进忽略表）。已有仓只在两处动手：还跟踪着 `.weave/token`
 * 就移出索引并单独落一笔（早期忽略表只收 `.mcp.json`，首提交把它卷了进来；工作区
 * 文件不动、不改写历史）；更新出厂文件后把它们补一笔提交——**只列出厂
 * 文件**（仓里同时住着 superagent 的手法库/档案与用户角色仓，整树 add 会把别人
 * 未提交的内容卷进 weave 的提交）。失败静默——git 缺席不该挡脚手架。
 */
async function ensureGitRepo(dir: string, refresh: boolean): Promise<void> {
  const run = (args: string[]): Promise<{ code: number; out: string } | null> =>
    new Promise((resolve) => {
      const child = spawn('git', ['-C', dir, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout?.on('data', (chunk) => {
        out += chunk.toString();
      });
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve({ code: code ?? -1, out }));
    });
  const git = async (args: string[]): Promise<boolean> => (await run(args))?.code === 0;
  if (!(await stat(path.join(dir, '.git')).then(() => true, () => false))) {
    if (!(await git(['init']))) return;
    // 身份 fallback（本机 2026-11-13 实测：daemon 子进程 env 无 GIT_AUTHOR_*、
    // 全局 user.name 缺失时 commit 静默失败 exit≠0）——写 local config，只兜
    // 缺席（已有全局身份的用户配置原样保留，local 缺省跟随全局）。
    await git(['config', 'user.name', 'weave']).catch(() => {});
    await git(['config', 'user.email', 'weave@local']).catch(() => {});
    await git(['add', '-A']);
    await git(['commit', '-m', 'chore: weave 出厂内容初始化']);
    return;
  }
  if (await git(['ls-files', '--error-unmatch', '.weave/token'])) {
    // 暂存区里除这条删除外还有别的改动（别的会话 staged 的）就不落库，下一拍再试。
    const staged = (await git(['rm', '--cached', '--quiet', '.weave/token']))
      ? await run(['diff', '--cached', '--name-only'])
      : null;
    const moved =
      staged?.code === 0 &&
      staged.out.trim() === '.weave/token' &&
      (await git(['commit', '-m', 'chore: .weave/token 移出版本库（机器本地凭据）']));
    // 没落成就把索引还原，不留一条悬着的暂存删除。
    if (!moved) await git(['reset', '--quiet', '--', '.weave/token']);
  }
  if (!refresh) return;
  const paths = (
    await Promise.all(
      factoryPaths(dir).map(async (p) =>
        (await stat(path.join(dir, p)).then(() => true, () => false)) ? p : null,
      ),
    )
  ).filter((p): p is string => p !== null);
  if (paths.length === 0) return;
  await git(['add', '--', ...paths]);
  await git(['commit', '-m', `chore: weave ${WEAVE_VERSION} 出厂内容更新`, '--', ...paths]);
}

/** 更新时会重写的出厂文件（补提交的路径白名单）。`agents/roles/` 下与用户角色仓
 *  同层，只能逐个列内置模板，不能整目录 add。 */
function factoryPaths(dir: string): string[] {
  const harness = coordinatorHarness(dir);
  const projectDir = HARNESS_DIRS[harness].projectDir;
  const skillsRoot = assetSurfaceFor(harness).projectSkillsRoots()[0]!;
  return [
    HARNESS_INSTRUCTION_FILES[harness][0],
    'README.md',
    `${projectDir}/settings.json`,
    `${projectDir}/helpers/hook-handler.cjs`,
    `${projectDir}/helpers/statusline.cjs`,
    '.weave/scaffold-version',
    ...BUILTIN_ROLE_TEMPLATES.map((tpl) => `agents/roles/${tpl.id}/weave-plugin.json`),
    ...COORDINATOR_SKILLS.map((skill) => `${skillsRoot}/${skill.name}/SKILL.md`),
  ];
}

/**
 * projects/ 目录对齐（2026-11-13 用户裁决：主项目管理收进超级代理仓 projects/，
 * 2026-11-13 二轮改名 project/ → projects/ + 会话层）：每个活跃普通项目一个
 * 子目录（目录名 = 项目名，非法字符换 `-`），带一页占位档案；**会话产物层
 * `projects/<项目>/<会话>/` 归上帝会话维护**（weave 只物化项目层，会话目录由
 * superagent 会话按约定建——会话名/id，全局产物集中地）。项目改名 → 子目录跟着
 * rename（旧名目录有用户内容也搬——改名是用户的明确动作）。归档/hidden/
 * superagent（自身）不出目录。daemon 启动时与 scaffoldCoordinator 同拍跑一次
 * （start.ts / dev-entry.ts），失败静默。
 */
export async function syncProjectDirs(projects: ProjectRepository, root?: string): Promise<void> {
  const saRoot = root ?? defaultSuperagentRoot();
  const base = path.join(saRoot, 'projects');
  await mkdir(base, { recursive: true }).catch(() => {});
  // 旧名搬迁（2026-11-13 二轮：project/ → projects/）：rename 从不删、目标已在 =
  // 已迁。旧目录若有内容而 projects/ 为空壳（COORDINATOR_DIRS 先 mkdir 过），
  // 把旧内容逐项并进新目录再让位。
  const legacy = path.join(saRoot, 'project');
  try {
    await stat(legacy);
    const targetEmpty = (await readdir(base).catch(() => [])).length === 0;
    if (targetEmpty) {
      await rename(legacy, base).catch(() => {});
    } else {
      const entries = await readdir(legacy).catch(() => [] as string[]);
      let allMoved = entries.length > 0;
      for (const entry of entries) {
        try {
          await rename(path.join(legacy, entry), path.join(base, entry));
        } catch {
          allMoved = false;
        }
      }
      if (allMoved && (await readdir(legacy).catch(() => ['x'])).length === 0) {
        await rm(legacy, { force: true }).catch(() => {});
      }
    }
  } catch {
    /* 旧目录不存在 = 新装或已迁 */
  }
  for (const p of projects.list()) {
    if (p.archivedAt || p.hidden || p.superagent) continue;
    const slug = p.name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || `project-${p.id}`;
    const dir = path.join(base, slug);
    try {
      await stat(dir);
      continue; // 已在：不碰内容（档案归上帝会话维护）
    } catch {
      /* 不存在 = 物化 */
    }
    // 旧名目录在（项目改过名）→ 按 .project-id marker 找回并整目录 rename；都
    // 没有才新建。marker 是 weave 物化标记——用户自己建的目录不被误搬。
    const oldDirs = await readdir(base).catch(() => [] as string[]);
    let moved = false;
    for (const old of oldDirs) {
      if (old === slug) continue;
      const marker = path.join(base, old, '.project-id');
      try {
        if ((await readFile(marker, 'utf-8')).trim() === String(p.id)) {
          await rename(path.join(base, old), dir).catch(() => {});
          moved = true;
          break;
        }
      } catch {
        /* 无 marker = 不是 we weave 物化的目录 */
      }
    }
    if (moved) continue;
    await mkdir(dir, { recursive: true }).catch(() => {});
    await writeFile(path.join(dir, '.project-id'), `${p.id}\n`, 'utf-8').catch(() => {});
    await writeFile(
      path.join(dir, 'README.md'),
      `# ${p.name}\n\n- 路径：${p.path}\n- 注册：${p.registeredAt}\n\n（项目档案归超级代理会话维护：目标、关键决定、会话纪要。）\n`,
      'utf-8',
    ).catch(() => {});
  }
}

// ---- 从角色模板实例化（协调者「创建角色」动词的输入）----

/** 出厂示例编排的名字（幂等键：同名即用户资产，永不覆盖）。 */
const EXAMPLE_ORCH_NAME = '记忆出口示例';

/**
 * 超级代理仓的出厂示例编排：手动触发 → 记忆出口两节点的最小形状，入停用态
 * （用户在画布上看见、复制或启用才跑）。演示「记忆出口节点长什么样」。
 */
async function ensureExampleOrchestration(
  orchestrations: NonNullable<ProvisionDeps['orchestrations']>,
  projectId: number,
): Promise<void> {
  const existing = orchestrations
    .list()
    .find((o) => o.projectId === projectId && o.name === EXAMPLE_ORCH_NAME);
  if (existing) return;
  orchestrations.insert({
    name: EXAMPLE_ORCH_NAME,
    projectId,
    startText: '把要沉淀的结论写进手动触发的正文里',
    nodes: [
      { id: 't:memory-demo', kind: 'trigger' },
      { id: 'm:project-verdicts', kind: 'memory' },
    ],
    edges: [
      {
        id: 'e1',
        from: 't:memory-demo',
        to: 'm:project-verdicts',
        text: '沉淀为站立判决：{upstream}',
      },
    ],
    enabled: false,
  });
}

export type ProvisionFromTemplateResult = ProvisionRoleResult;

/**
 * 从角色插件目录实例化角色：读该目录 manifest 的 `role` 段 → provisionRole。
 * 插件目录 = 协调者仓库 `roles/<id>/weave-plugin.json`（脚手架物化的基础七型），
 * 或市场安装的任意角色插件目录——同一份读取路径。
 */
export async function provisionRoleFromTemplate(
  deps: ProvisionDeps,
  input: { name: string; pluginDir: string },
): Promise<ProvisionFromTemplateResult> {
  let raw: string;
  try {
    raw = await readFile(path.join(input.pluginDir, 'weave-plugin.json'), 'utf-8');
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: `Cannot read role plugin manifest: ${err instanceof Error ? err.message : err}`,
    };
  }
  const role = readRoleManifest(raw);
  if (!role.ok) return { ok: false, status: 400, error: role.error };
  return provisionRole(deps, { name: input.name, manifest: role.role, ...role.role });
}
