import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { readDaemonState } from '../daemon/state.js';
import { getAuthPath } from '../db/paths.js';
import { WEAVE_VERSION } from '../version.js';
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
import { BUILTIN_ROLE_TEMPLATES, COORDINATOR_PERSONA, COORDINATOR_SKILLS } from '../install/role-manifests.js';
import { BUILTIN_MCP_SERVERS, type BuiltinMcpServer } from '../install/builtin-mcp.js';
import { generateStatuslineScript } from '../statusline/generator.js';
import { readStatuslineConfig } from '../statusline/manager.js';
import { projectHarnessIdsSync } from '../daemon/project-harnesses.js';
import { assetSurfaceFor, captureSurfaceFor } from '../surfaces.js';
import type { ProjectRepository } from '../repositories/projects.js';

/** 内置 MCP 端点（测试注入缝；缺省读 daemon state + auth.json）。 */
export interface McpEndpoint {
  port: number;
  token: string | null;
}

/** 协调者仓的接入 harness 集合（无 config.yaml 的老项目回落注册表首个，与 projectHarnessIds 同一判据）。 */
export function coordinatorHarnesses(dir: string): Harness[] {
  return projectHarnessIdsSync(dir);
}

/** 协调者仓的 harness（无 config.yaml 的老项目回落注册表首个，与 projectHarnessIds 同一判据）。 */
export function coordinatorHarness(dir: string): Harness {
  return coordinatorHarnesses(dir)[0]!;
}

/** 协调者仓的项目指令文件名（CLAUDE.md / AGENTS.md 由 core 表派生）。 */
export function coordinatorInstructionFile(dir: string): string {
  return HARNESS_INSTRUCTION_FILES[coordinatorHarness(dir)][0];
}

export const MANAGED_BLOCK_START = '<!-- weave:managed:start -->';
export const MANAGED_BLOCK_END = '<!-- weave:managed:end -->';

export function renderManagedBlock(body: string): string {
  return `${MANAGED_BLOCK_START}\n${body}\n${MANAGED_BLOCK_END}\n`;
}

function replaceManagedBlock(existing: string, block: string): string {
  const start = existing.indexOf(MANAGED_BLOCK_START);
  const end = existing.indexOf(MANAGED_BLOCK_END, start);
  if (start < 0 || end < 0) return `${block}${existing}`;
  const after = end + MANAGED_BLOCK_END.length;
  const tail = existing.slice(after).replace(/^\r?\n/, '');
  const before = existing.slice(0, start);
  return `${before}${block}${tail}`;
}

/**
 * 出厂指令文件托管块迁移：整文件旧人设 → 换成托管块；旧人设 + 用户追加 →
 * 旧人设移进块、追加内容保留；用户改过旧人设 → 原样保留 + 末尾追加块并标
 * userContentPreserved；已有托管块 → 只替换块内内容。
 */
export async function writeManagedInstruction(
  file: string,
  legacyBody: string,
  newBody: string,
): Promise<{ changed: boolean; userContentPreserved: boolean }> {
  const block = renderManagedBlock(newBody);
  let existing: string | null = null;
  try {
    existing = await readFile(file, 'utf-8');
  } catch {
    existing = null;
  }
  if (existing === null || existing === '') {
    await writeFileAtomic(file, block);
    return { changed: true, userContentPreserved: false };
  }
  if (existing.includes(MANAGED_BLOCK_START) && existing.includes(MANAGED_BLOCK_END)) {
    const next = replaceManagedBlock(existing, block);
    if (next === existing) return { changed: false, userContentPreserved: false };
    await writeFileAtomic(file, next);
    return { changed: true, userContentPreserved: false };
  }
  if (existing === legacyBody) {
    await writeFileAtomic(file, block);
    return { changed: true, userContentPreserved: false };
  }
  if (legacyBody && existing.startsWith(legacyBody)) {
    const rest = existing.slice(legacyBody.length).replace(/^\r?\n+/, '');
    await writeFileAtomic(file, rest ? `${block}\n${rest}` : block);
    return { changed: true, userContentPreserved: false };
  }
  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  await writeFileAtomic(file, `${existing}${sep}${block}`);
  return { changed: true, userContentPreserved: true };
}

// ---- 内建仓库项目档 MCP + 托管 ignore（E4 验收⑥）----

export interface EnsureBuiltinMcpOptions {
  /** 要下发/确保的内置服务子集；缺省全量（superagent 协调者仓）。 */
  servers?: readonly BuiltinMcpServer[];
  /** local = 内建仓库（带本机令牌；weave-notify 另带项目 token）；project = 普通项目（只带项目 Bearer）。 */
  auth?: 'local' | 'project';
}

/**
 * 内置 MCP 项目档（Streamable HTTP）：按项目自己的每个 harness 经 `AssetSurface`
 * 写入，不直接碰任何 harness 的配置文件形状。url 用 daemon 当前端口；令牌形态：
 * - 内建仓库（auth=local）：值读 `<local>/auth.json` 进 `x-weave-local` 头；
 *   `projectToken` 给定时 weave-notify 额外带 `authorization: Bearer <项目token>`
 *   （发送组经它解析会话/项目级联归属；控制组非 superagent 403）。
 * - 普通项目（auth=project）：只带 `authorization: Bearer <项目token>`，不落本机令牌；
 *   路由按项目 token 做项目作用域。
 * 幂等合并：已有名字不覆盖（用户的），只补缺的服务。
 */
export async function ensureBuiltinMcp(
  dir: string,
  endpoint?: McpEndpoint,
  projectToken?: string,
  opts: EnsureBuiltinMcpOptions = {},
): Promise<void> {
  const servers = opts.servers ?? BUILTIN_MCP_SERVERS;
  const auth = opts.auth ?? 'local';
  const port = endpoint?.port ?? readDaemonState()?.port ?? 6420;
  let token = endpoint?.token ?? null;
  if (auth === 'local' && token == null) {
    try {
      const parsed = JSON.parse(await readFile(getAuthPath(), 'utf-8')) as { localToken?: unknown };
      token = typeof parsed.localToken === 'string' ? parsed.localToken : null;
    } catch {
      token = null;
    }
  }
  if (auth === 'project' && !projectToken) return;
  for (const harness of projectHarnessIdsSync(dir)) {
    const surface = assetSurfaceFor(harness);
    if (!surface.mcpScopes().includes('project')) continue;
    const existing = await surface.mcpRead('project', dir, homedir());
    for (const builtin of servers) {
      if (builtin.name in existing) continue;
      const headers: Record<string, string> = {};
      if (auth === 'project') {
        headers.authorization = `Bearer ${projectToken}`;
      } else {
        if (token) headers['x-weave-local'] = token;
        if (builtin.name === 'weave-notify' && projectToken) {
          headers.authorization = `Bearer ${projectToken}`;
        }
      }
      const config: McpServerConfig = {
        type: 'http',
        url: `https://127.0.0.1:${port}/api${builtin.path}`,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
      await surface.mcpWrite('project', dir, homedir(), builtin.name, config);
    }
    // Claude Code 把项目 .mcp.json 里的服务器默认当「待批准」（Pending approval），
    // 未批准就完全不连接——weave 自己物化的内置服务必须同时写进项目 settings 的
    // 批准名单，否则会话里全部不可用。用户显式禁用的不覆盖。
    if (surface.mcpEnableRead && surface.mcpEnableWrite) {
      const { overrides } = await surface.mcpEnableRead(dir);
      for (const builtin of servers) {
        const state = overrides[builtin.name];
        if (state === 'enabled' || state === 'disabled') continue;
        await surface.mcpEnableWrite(dir, builtin.name, 'enabled');
      }
    }
  }
}

/** weave 写进内建仓库的机器本地文件：带本机凭据或纯运行期产物，永不进版本历史。 */
export const LOCAL_ONLY_IGNORES = [
  '.mcp.json',
  '.codex/config.toml',
  '.weave/token',
  'scheduled_tasks.lock',
  '__pycache__/',
  '*.pyc',
  '.playwright-cli/',
  '.weave/tmp/',
  'projects/*/.tmp/',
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

export const SESSION_CONTEXT_RULE = `

## 会话跨项目元信息维护

- 仅当用户当前消息出现项目引用 \`#p<项目id>「项目名」\` 或会话引用 \`#<会话id>「会话名」\` 时处理：先解析被引用会话的所属项目 id，忽略当前会话所属项目、无效或重复引用。
- 对每个候选项目调用 \`consider_session_project_context\`（weave-sessions）：\`added\` 已由服务端决策模型加入；\`skipped\` 不加；\`undecided\` 或 \`decided:'agent'\` 时自行判断该引用是否为当前任务真正需要的关联工作上下文（其代码/文件/记录会被查阅或修改），不是顺带提及。
- 判断需要时先 \`get_session_project_context\` 取 revision，再把现有 \`projectIds\` 合并候选后调 \`save_session_project_context\`（去重、不含主仓、≤50）；revision 冲突时重读合并再写。不需要则不写。
- 用户明确要求取消某关联时，从 \`projectIds\` 移除对应 id 后保存；未出现引用或无法解析时不改元信息，不猜主仓。
- 主仓只能在新建会话时选择，agent 不改写；元信息仅作工作上下文参考，不是权限范围。
`;

export const COORDINATOR_README =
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
        SESSION_CONTEXT_RULE,
        generateHookHandler(WEAVE_VERSION),
        generateSettingsJson({
          components: CAPTURE_COMPONENTS,
          hooks: DEFAULT_HOOKS,
          platform: { os: 'linux', arch: 'x64', nodeVersion: '', shell: 'sh', homeDir: '', configDir: '' },
          helpersDir: '<helpers>',
        }),
        BUILTIN_MCP_SERVERS.map((s) => [s.name, s.path, s.audience, s.roleRepo]),
        LOCAL_ONLY_IGNORES,
      ]),
    )
    .digest('hex');
}

export const FACTORY_FINGERPRINT = computeFactoryFingerprint();

const writeChains = new Map<string, Promise<void>>();

async function writeFileAtomicOnce(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, 'utf-8');
    try {
      await rename(tmp, file);
    } catch (first) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        await rename(tmp, file);
      } catch {
        throw first;
      }
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * 原子写：随机临时后缀 + 同路径串行化，先写再 rename。仓里随时有会话在读配置与
 * 采集脚本，不能让它们读到写了一半的文件。
 */
export async function writeFileAtomic(file: string, content: string): Promise<void> {
  const key = path.resolve(file);
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => writeFileAtomicOnce(file, content));
  writeChains.set(key, next);
  const cleanup = (): void => {
    if (writeChains.get(key) === next) writeChains.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

/**
 * 托管 `.gitignore`：把机器本地文件挡在版本历史外。只追加缺的行、不覆写用户内容
 * （全部已在 = no-op；没有文件 = 创建）。
 */
export async function ensureGitignore(dir: string): Promise<void> {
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
export async function ensureProjectCapture(
  dir: string,
  harnesses: readonly Harness[] = coordinatorHarnesses(dir),
): Promise<void> {
  for (const harness of harnesses) {
    if (captureSurfaceFor(harness)?.supportsProjectCapture !== true) continue;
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
}

export interface FactoryCaptureStatus {
  harness: Harness;
  captureInstalled: boolean;
  helperPresent: boolean;
  scriptVersion: string | null;
  scriptVersionBehind: boolean;
  /** codex 信任状态：null = 未知/未确认（weave 不代签）。 */
  hooksTrusted: boolean | null;
}

export async function factoryCaptureStatusOf(
  dir: string,
  harnesses: readonly Harness[],
  home: string = homedir(),
): Promise<FactoryCaptureStatus[]> {
  const out: FactoryCaptureStatus[] = [];
  for (const harness of harnesses) {
    const surface = captureSurfaceFor(harness);
    if (!surface) {
      out.push({
        harness,
        captureInstalled: false,
        helperPresent: false,
        scriptVersion: null,
        scriptVersionBehind: false,
        hooksTrusted: null,
      });
      continue;
    }
    const health = await surface
      .scriptHealth({ home, projectPath: dir })
      .catch(() => null);
    const installed = await surface
      .readUserCapture({ home })
      .then((s) => s.installed && s.helperPresent)
      .catch(() => false);
    const projectInstalled = health?.source === 'project' && health.present && health.weaveOwned;
    const captureInstalled = projectInstalled || installed;
    const version = health?.generatedVersion ?? null;
    const hooksTrusted = surface.readHooksTrust
      ? await surface.readHooksTrust({ home }).catch(() => null)
      : null;
    out.push({
      harness,
      captureInstalled,
      helperPresent: health?.present === true || installed,
      scriptVersion: version,
      scriptVersionBehind: version != null && version !== WEAVE_VERSION,
      hooksTrusted,
    });
  }
  return out;
}

export async function trackedIgnoredFiles(dir: string): Promise<string[]> {
  return new Promise<string[]>((resolve) => {
    const child = spawn('git', ['-C', dir, 'ls-files', '-ci', '--exclude-standard'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    child.on('error', () => resolve([]));
    child.on('close', (code) => {
      if (code !== 0) return resolve([]);
      resolve(out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    });
  });
}

/**
 * 出厂内容落地记录（超级代理项目行的 `meta.factoryStamp`）。记在库里而不只记
 * 文件：仓里的文件 superagent 会话改得到、git 也回退得了，只信文件会把「已经
 * 更新过」判丢。
 */
export interface FactoryFileHash {
  desired: string;
  applied: string;
}

export interface FactoryStamp {
  version: string;
  fingerprint: string;
  appliedAt: string;
  state?: 'ready' | 'applying' | 'failed';
  error?: string | null;
  userContentPreserved?: boolean;
  mirrorError?: string | null;
  harnesses?: Harness[];
  files?: Record<string, FactoryFileHash>;
  skills?: string[];
  capture?: FactoryCaptureStatus[];
  trackedLocalFiles?: string[];
}

/** 出厂物化版本戳（`<dir>/.weave/scaffold-version`）：仓侧的对证——库里的记录
 *  与它对不上（仓被回退/手工删除、库是从备份恢复的）就再更新一遍。**写入
 *  `initVersion` 键**（与 `weave init` 的 `.weave/config.yaml` 同字段）——版本滞后
 *  提醒（detectInitVersionLag）读的就是这个口径。 */
export const SCAFFOLD_STAMP_FILE = 'scaffold-version';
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

export function appliedStampOf(projects: ProjectRepository, dir: string): FactoryStamp | null {
  const row = projects.getByPath(dir);
  const raw = (row && projects.getMeta(row.id)?.factoryStamp) as Partial<FactoryStamp> | undefined;
  if (typeof raw?.version !== 'string' || typeof raw.fingerprint !== 'string') return null;
  return {
    ...raw,
    version: raw.version,
    fingerprint: raw.fingerprint,
    appliedAt: raw.appliedAt ?? '',
  };
}

export const fingerprintOf = (deps: { factoryFingerprint?: string }): string =>
  deps.factoryFingerprint ?? FACTORY_FINGERPRINT;

function sha256Of(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** 出厂内容是否待更新（脚手架与 `factory-status` 同一份判据）。 */
export async function needsFactoryApply(
  applied: FactoryStamp | null,
  dir: string,
  fingerprint: string,
): Promise<boolean> {
  if (
    applied === null ||
    applied.version !== WEAVE_VERSION ||
    applied.fingerprint !== fingerprint ||
    (await readFactoryStamp(dir)) !== applied.version ||
    applied.state === 'failed' ||
    applied.state === 'applying'
  ) {
    return true;
  }
  const harnesses = coordinatorHarnesses(dir);
  if (applied.harnesses) {
    const a = [...applied.harnesses].sort().join(',');
    const b = [...harnesses].sort().join(',');
    if (a !== b) return true;
  }
  if (applied.files) {
    for (const [rel, entry] of Object.entries(applied.files)) {
      const content = await readFile(path.join(dir, rel), 'utf-8').catch(() => null);
      if (content === null || sha256Of(content) !== entry.applied) return true;
    }
  }
  if (applied.skills) {
    for (const rel of applied.skills) {
      const ok = await stat(path.join(dir, rel)).then((s) => s.isFile(), () => false);
      if (!ok) return true;
    }
  }
  return false;
}

/** 出厂清单哈希（desired/applied 哈希落库用）。 */
export function factoryFileHashesOf(dir: string, files: readonly string[]): FactoryStamp['files'] {
  const out: Record<string, FactoryFileHash> = {};
  for (const rel of files) {
    try {
      const content = readFileSync(path.join(dir, rel), 'utf-8');
      out[rel] = { desired: sha256Of(content), applied: sha256Of(content) };
    } catch {
      // 缺失文件由 needsFactoryApply 另行判
    }
  }
  return out;
}

/**
 * 内置仓 git 化：无 `.git` 时 `git init` + `add -A` + 首次提交（首装时仓里只有
 * 出厂内容，机器本地文件已进忽略表）。已有仓只在两处动手：还跟踪着 `.weave/token`
 * 就移出索引并单独落一笔（早期忽略表只收 `.mcp.json`，首提交把它卷了进来；工作区
 * 文件不动、不改写历史）；更新出厂文件后把它们补一笔提交——**只列出厂
 * 文件**（仓里同时住着 superagent 的手法库/档案与用户角色仓，整树 add 会把别人
 * 未提交的内容卷进 weave 的提交）。失败静默——git 缺席不该挡脚手架。
 */
export async function ensureGitRepo(dir: string, refresh: boolean): Promise<void> {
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
export function factoryPaths(dir: string): string[] {
  const harnesses = coordinatorHarnesses(dir);
  const instructionFiles = new Set<string>();
  const skillRoots = new Set<string>();
  const captureDirs = new Set<string>();
  for (const harness of harnesses) {
    for (const f of HARNESS_INSTRUCTION_FILES[harness]) instructionFiles.add(f);
    for (const root of assetSurfaceFor(harness).projectSkillsRoots()) skillRoots.add(root);
    if (captureSurfaceFor(harness)?.supportsProjectCapture === true) {
      captureDirs.add(HARNESS_DIRS[harness].projectDir);
    }
  }
  return [
    ...instructionFiles,
    'README.md',
    '.gitignore',
    ...[...captureDirs].flatMap((projectDir) => [
      `${projectDir}/settings.json`,
      `${projectDir}/helpers/hook-handler.cjs`,
      `${projectDir}/helpers/statusline.cjs`,
    ]),
    '.weave/scaffold-version',
    ...BUILTIN_ROLE_TEMPLATES.map((tpl) => `agents/roles/${tpl.id}/weave-plugin.json`),
    ...[...skillRoots].flatMap((root) =>
      COORDINATOR_SKILLS.map((skill) => `${root}/${skill.name}/SKILL.md`),
    ),
  ];
}

