import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Harness } from '@weavecode/core';
import { installForm, linkOrCopy, removeInstalled } from '@weavecode/harness';
import { WEAVE_VERSION } from '../version.js';
import { builtinMarketDir, builtinPacksDir, ensureBuiltinMarket } from '../market/builtin.js';
import { assetSurfaceFor } from '../surfaces.js';
import { parseToolkitPack } from '../hooks/toolkit-scan.js';
import { scaffoldCoordinator, syncProjectDirs } from '../rpg/provisioning.js';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { OrchestrationRepository } from '../repositories/orchestrations.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { RpgRoleRepository } from '../rpg/roles.js';
import { backfillVisualRefs } from '../hooks/visualizations.js';
import type { BootScope } from './boot-tree.js';

/**
 * daemon 启动生命周期——两个入口共用（start.ts 生产 / dev-entry.ts 开发）。
 *
 * 启动时要做的事（含「升级后启动」的一次性补齐）全部收口在这里，入口只调
 * runStartupLifecycle。后续新增生命周期逻辑：升级后跑一次的加进 UPGRADE_TASKS，
 * 每次启动都跑的加进 runStartupLifecycle，不再往两个入口各抄一份。
 *
 * 升级判据：settings 表 `lifecycle.appliedVersion` 记「版本号 + 升级任务指纹」。
 * 版本变了、任务清单或默认 skill 清单变了（开发模式）或首次启动 → 跑一遍
 * UPGRADE_TASKS；全部成功才前移戳，失败不前移、下次启动重试。
 */

/** 默认用户级安装的内置 weave-* skill（包名 = skill 名，targets 读包内 weave.json）。 */
export const DEFAULT_USER_SKILLS = [
  'weave-relay',
  'weave-launch',
  'weave-notify',
  'weave-process-inject',
  'weave-user-guide',
] as const;

const LIFECYCLE_STAMP_KEY = 'lifecycle.appliedVersion';
const PROMPT_HASH_BACKFILL_KEY = 'lifecycle.promptHashBackfilled';

export interface DefaultSkillSpec {
  name: string;
  sourceDir: string;
  targets: Harness[];
}

export interface StartupLifecycleDeps {
  db: DatabaseSync;
  libraries: Pick<LibraryRepository, 'add' | 'dataRoot'>;
  projects: ProjectRepository;
  roles: RpgRoleRepository;
  orchestrations: Pick<OrchestrationRepository, 'insert' | 'list'>;
  hookEvents: Pick<HookEventRepository, 'backfillPromptHash' | 'listBySession'>;
  sessions: Pick<SessionRepository, 'sessionsWithoutVisualRef' | 'setVisualRef'>;
  /** 测试注入：版本号（缺省 WEAVE_VERSION）。 */
  version?: string;
  /** 测试注入：家目录（缺省 homedir()）。 */
  home?: string;
  /** 测试注入：超级代理仓根（缺省真实根；vitest 下必须给隔离根）。 */
  superagentRoot?: string;
  /** 测试注入：跳过超级代理脚手架。 */
  skipScaffold?: boolean;
  log?: (line: string) => void;
  tree?: BootScope;
}

export interface UpgradeContext {
  deps: StartupLifecycleDeps;
  defaultSkills: DefaultSkillSpec[];
}

export interface UpgradeTask {
  id: string;
  run(ctx: UpgradeContext): Promise<void>;
}

/** 升级后启动时跑的一次性任务（版本戳变化 / 首次启动）。新增升级逻辑加在这里。 */
export const UPGRADE_TASKS: readonly UpgradeTask[] = [
  {
    id: 'default-user-skills',
    run: ({ deps, defaultSkills }) => installDefaultUserSkills(deps, defaultSkills),
  },
  {
    id: 'visual-ref-backfill',
    run: async ({ deps }) => {
      await backfillVisualRefs(deps.hookEvents, deps.sessions);
    },
  },
];

async function resolveDefaultSkillSpecs(
  deps: StartupLifecycleDeps,
  tree?: BootScope,
): Promise<DefaultSkillSpec[]> {
  const packsRoot = builtinPacksDir(deps.libraries.dataRoot);
  const specs: DefaultSkillSpec[] = [];
  for (const name of DEFAULT_USER_SKILLS) {
    const read = async (): Promise<DefaultSkillSpec> => {
      const packDir = path.join(packsRoot, 'core-skills', name);
      const pack = await parseToolkitPack(packDir, { root: packsRoot, provenance: 'builtin' }, 'core-skills');
      const sourceDir = path.join(packDir, 'skills', name);
      const dirOk = await stat(sourceDir).then((s) => s.isDirectory(), () => false);
      if (!pack || !pack.skills.includes(name) || !dirOk) {
        throw new Error(`builtin skill pack missing: ${name}`);
      }
      return { name, sourceDir, targets: pack.targets };
    };
    specs.push(tree ? await tree.node(`skill-${name}`, '解析默认 skill', read) : await read());
  }
  return specs;
}

/** 幂等铺一个用户级 skill：指向源的活链接不动；副本或悬空链接重铺；缺席才装。 */
async function ensureGlobalSkill(
  sourceDir: string,
  name: string,
  harness: Harness,
  home: string,
): Promise<'installed' | 'refreshed' | 'kept'> {
  const target = path.join(assetSurfaceFor(harness).globalSkillsRoots(home)[0], name);
  const form = await installForm(target);
  if (form === 'link' && (await stat(target).then((s) => s.isDirectory(), () => false))) return 'kept';
  if (form !== 'absent') await removeInstalled(target);
  await linkOrCopy(sourceDir, target);
  return form === 'absent' ? 'installed' : 'refreshed';
}

async function installDefaultUserSkills(
  deps: StartupLifecycleDeps,
  specs: DefaultSkillSpec[],
): Promise<void> {
  const home = deps.home ?? homedir();
  const log = deps.log ?? ((line: string) => console.log(`[weave] ${line}`));
  for (const spec of specs) {
    for (const harness of spec.targets) {
      const outcome = await ensureGlobalSkill(spec.sourceDir, spec.name, harness, home);
      if (outcome !== 'kept') log(`default skill ${spec.name} -> ${harness} (${outcome})`);
    }
  }
}

function stampOf(version: string, specs: DefaultSkillSpec[]): string {
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        tasks: UPGRADE_TASKS.map((t) => t.id),
        skills: specs.map((s) => [s.name, s.targets]),
      }),
    )
    .digest('hex')
    .slice(0, 16);
  return `${version}|${fingerprint}`;
}

function readSetting(db: DatabaseSync, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value?: unknown }
      | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  }
}

function writeSetting(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

async function runUpgradeTasks(
  deps: StartupLifecycleDeps,
  log: (line: string) => void,
  tree?: BootScope,
): Promise<void> {
  const specs = tree
    ? await tree.node('resolve-skill-specs', '解析默认 skill 规格', (child) =>
        resolveDefaultSkillSpecs(deps, child),
      )
    : await resolveDefaultSkillSpecs(deps);
  const stamp = stampOf(deps.version ?? WEAVE_VERSION, specs);
  if (readSetting(deps.db, LIFECYCLE_STAMP_KEY) === stamp) return;
  for (const task of UPGRADE_TASKS) {
    if (tree) await tree.node(task.id, '升级任务', () => task.run({ deps, defaultSkills: specs }));
    else await task.run({ deps, defaultSkills: specs });
  }
  writeSetting(deps.db, LIFECYCLE_STAMP_KEY, stamp);
  log(`startup upgrade tasks applied (${stamp})`);
}

export async function runStartupLifecycle(deps: StartupLifecycleDeps): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(`[weave] ${line}`));
  const tree = deps.tree;
  // 内置仓落地必须先于装载与升级任务：内置规则包装载根、工具包扫描根与默认 skill
  // 源都指向 <dataDir>/market/weave。
  const market = tree
    ? await tree.node('builtin-market', '内置市场落地', () => ensureBuiltinMarket({ libraries: deps.libraries }))
    : await ensureBuiltinMarket({ libraries: deps.libraries });
  if (market.error) {
    log(`builtin market unavailable: ${market.error}`);
  } else if (market.changed) {
    log(`builtin market ${market.form === 'link' ? 'linked' : 'copied'} -> ${builtinMarketDir(deps.libraries.dataRoot)}`);
  }
  if (!market.error) {
    try {
      if (tree) await tree.node('upgrade-tasks', '升级任务', (child) => runUpgradeTasks(deps, log, child));
      else await runUpgradeTasks(deps, log);
    } catch (err) {
      log(`startup upgrade tasks failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // 升级前入库的开轮事件补算正文 hash：只跑一次（跑完记戳），分批让出事件循环，
  // 失败不影响启动、下次启动续跑。
  if (readSetting(deps.db, PROMPT_HASH_BACKFILL_KEY) === null) {
    const backfill = (): Promise<void> =>
      deps.hookEvents
        .backfillPromptHash()
        .then(() => writeSetting(deps.db, PROMPT_HASH_BACKFILL_KEY, '1'))
        .catch(() => {});
    if (tree) void tree.node('prompt-hash-backfill', '回填 prompt hash', backfill);
    else void backfill();
  }
  if (!deps.skipScaffold) {
    // 超级代理项目物化 = 首装脚手架 + weave 版本变化时重写出厂文件（用户自建文件不碰）；
    // 失败不拦 daemon（项目面少一座房，其余照常）。
    const scaffold = async (child?: BootScope): Promise<void> => {
      const materialize = async (): Promise<void> => {
        try {
          await scaffoldCoordinator(
            { projects: deps.projects, roles: deps.roles, orchestrations: deps.orchestrations },
            deps.superagentRoot,
          );
        } catch (err) {
          log(`superagent scaffold failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      if (child) await child.node('scaffold-coordinator', '物化协调者仓', materialize);
      else await materialize();
      const syncDirs = () => syncProjectDirs(deps.projects, deps.superagentRoot).catch(() => {});
      if (child) await child.node('sync-project-dirs', '同步项目目录', syncDirs);
      else await syncDirs();
    };
    if (tree) void tree.node('superagent-scaffold', '超级代理脚手架', (child) => scaffold(child));
    else void scaffold();
  }
}
