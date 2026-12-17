import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Harness } from '@weavecode/core';
import type { PluginScope, PluginSurface } from '@weavecode/harness';
import { hashFile } from '../install/fingerprint.js';
import { harnessDisplayName } from '../surfaces.js';
import type { ProjectRepository, ProjectRow } from '../repositories/projects.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import { marketLibraryRoots } from '../market/resolve.js';
import { marketIdOf } from '../market/identity.js';
import { installPluginPack } from '../install/plugin-install.js';
import type { LoadedPluginInfo, PluginManager } from './plugin-loader.js';
import { effective, setProjectEnabled } from './plugin-project-state.js';
import { evaluateModHostGate } from './toolkit-gate.js';
import {
  builtinToolkitRoot,
  discoverToolkitPacks,
  type ToolkitPack,
  type ToolkitSource,
} from './toolkit-scan.js';
import {
  buildFilePlan,
  cleanupLegacyCopies,
  fileExists,
  isPluginPack,
  pluginTargetsOf,
  projectFileNamespaces,
  projectPackFiles,
  pruneEmptyDirs,
  readRecord,
  readRecordHealed,
  recordPathFor,
  scanLegacyCopies,
  type ToolkitRecord,
} from './toolkit-files.js';

export { projectFileNamespaces, projectPackFiles };
export type { ToolkitRecord };
export { isVersionAtLeast, evaluateModHostGate } from './toolkit-gate.js';
export type { ModHostGate } from './toolkit-gate.js';

/**
 * 批 10 工具包服务，批 3 改插件包管线：按包成分分三条既有管线启用/禁用——
 *   ① 插件包（mod 同机制，H2）→ harness PluginSurface 全局安装（幂等两步
 *      CLI）+ 项目启用；**项目插件位零副本**（宿主不扫描项目插件位——H4，
 *      存量副本读时自愈清扫，list 报 legacyCopies），disable 只关项目启用、
 *      全局安装保留；
 *   ② 表面解包（裸表面/非插件管线目标 → 批 4a AssetSurface 目标目录，同 checksum 清扫）；
 *   ③ weave 规则成分（按项目 `meta.plugins.enabled` 开关——D3 effective 单点，
 *      全局 plugin_states 仍是「默认启用」，不再按项目 flip）。
 * 状态单一事实源 = 落盘事实 + D3 effective；`projects.meta.toolkit.enabled[]`
 * 只是索引，读侧以磁盘与 effective 校验为准（meta 读时自愈）。
 */

export type ToolkitErrorCode = 'not-found' | 'host-version' | 'invalid';

export class ToolkitError extends Error {
  constructor(
    message: string,
    readonly code: ToolkitErrorCode,
  ) {
    super(message);
    this.name = 'ToolkitError';
  }
}

export interface ToolkitPackInfo extends ToolkitPack {
  /** 所属仓库 namespace（市场身份，`marketIdOf(pack.dir)`）：内置包 = `weave`、
   *  外部市场包 = 该市场 id、不在任何市场下的包缺省（前端归「本地」）。 */
  namespace?: string;
  /** 读侧：落盘/级联事实校验后的启用态。 */
  enabled: boolean;
  /** 是否已安装（插件包 = harness 全局安装态；表面包 = 本项目落盘记录；weave 装载即源恒 true）。 */
  installed: boolean;
  /** 插件注册键 `<name>@<市场>`：仅插件管线落地的包有；表面/纯 SPI 包无。 */
  key?: string;
  /** 该键已登记的安装 scope（`user` = 全局装、`project` = 项目内装）；未装为空。 */
  scopes?: PluginScope[];
  /** weave 成分的装载状态（loader 未就绪时缺省）。 */
  weave?: { status: LoadedPluginInfo['status']; ruleCount: number; error?: string };
}

export interface ToolkitListResult {
  packs: ToolkitPackInfo[];
  /** 项目插件位残留（Weave 旧副本；宿主不加载，可安全清理）。 */
  legacyCopies: string[];
}

export interface ToolkitToggleResult {
  pack: ToolkitPackInfo;
  warnings: string[];
}

/** 包清单缓存时长：面板重复打开/多端同时打开的主要收益都在这段时间内。 */
const PACKS_TTL_MS = 10_000;

export interface ToolkitServiceDeps {
  projects: ProjectRepository;
  states: PluginStateRepository;
  /** loader 门面（daemon 侧为 PluginManager；测试可注入桩）。 */
  plugins: Pick<PluginManager, 'list' | 'setPluginEnabled'>;
  /** 覆盖内置扫描根（测试）。 */
  builtinRoot?: string;
  /** managed 市场资源（M3 装载桥：市场根同管线入扫描源）；缺省不扫市场。 */
  libraries?: Pick<LibraryRepository, 'list'>;
  /** 覆盖宿主版本探测（测试；键 = harness）。 */
  hostVersion?: Partial<Record<Harness, () => Promise<string | null>>>;
  /** 插件安装面覆盖（测试注入假 exec 的 surface；缺省经 registry 取）。 */
  pluginSurfaces?: Partial<Record<Harness, PluginSurface>>;
}

export class ToolkitService {
  private packsCache: { at: number; key: string; packs: Promise<ToolkitPack[]> } | undefined;

  constructor(private readonly deps: ToolkitServiceDeps) {}

  /** 扫描源：内置根（测试可覆盖）+ managed 市场资源根。 */
  private sources(): ToolkitSource[] {
    const builtin = this.deps.builtinRoot ?? builtinToolkitRoot();
    const sources: ToolkitSource[] = [{ root: builtin, provenance: 'builtin' }];
    if (this.deps.libraries) {
      for (const root of marketLibraryRoots(this.deps.libraries)) {
        sources.push({ root, provenance: 'market' });
      }
    }
    // 按解析形去重；首见优先 = builtin > market
    const seen = new Set<string>();
    return sources.filter((s) => {
      const key = path.resolve(s.root);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * 各扫描源并行发现（市场源要下钻 10 层，一个一个来就是把最慢的那个乘上根数）。
   *
   * 盘上清单只在装/卸/导入市场时才变，而 `list` 是面板每次打开都要打的一发
   * （实测 ~200ms）——10s 内复用上一次的扫描结果，在飞请求共用同一个 Promise
   * （单飞）。缓存键带扫描根集合：导入/移除市场换了根即重扫，不等 TTL。
   */
  private async allPacks(): Promise<ToolkitPack[]> {
    const sources = this.sources();
    const key = sources.map((s) => path.resolve(s.root)).join('|');
    const now = Date.now();
    const cached = this.packsCache;
    if (cached && cached.key === key && now - cached.at < PACKS_TTL_MS) return cached.packs;
    const packs = Promise.all(sources.map((s) => discoverToolkitPacks(s))).then((per) => per.flat());
    const entry = { at: now, key, packs };
    this.packsCache = entry;
    // 扫描失败不留缓存：一次瞬时错误不该把面板钉在空列表上 10s。
    packs.catch(() => {
      if (this.packsCache === entry) this.packsCache = undefined;
    });
    return packs;
  }

  /**
   * 包清单 + 启用态（读侧以落盘/级联校验），顺带把 meta 索引自愈到事实、
   * 清扫存量项目插件副本。`source` 消歧：同 id 可同时来自内置与市场
   * （provenance 不同），精确匹配 sourceRoot，缺省 builtin 优先。
   */
  async list(projectId: number): Promise<ToolkitListResult> {
    const project = this.requireProject(projectId);
    const packs = await this.allPacks();
    // 各包的读侧判定互不依赖（各自读盘/读表），并行取、按包序收集。
    const infos = await Promise.all(packs.map((pack) => this.packInfo(project, pack)));
    await this.healMeta(project, infos);
    return { packs: infos, legacyCopies: await scanLegacyCopies(project.path) };
  }

  /** 幂等启用：已启用（记录在且文件齐）→ 无任何写入，直接回后置状态。 */
  async enable(
    projectId: number,
    packId: string,
    sourceRoot?: string,
  ): Promise<ToolkitToggleResult> {
    const project = this.requireProject(projectId);
    const pack = await this.resolvePack(packId, sourceRoot);
    const warnings: string[] = [];

    if (pack.kind === 'mod') {
      for (const { harness, surface } of this.pipelineTargets(pack)) {
        if (!surface.minHostVersion || !surface.hostVersion) continue;
        const detect = this.deps.hostVersion?.[harness] ?? surface.hostVersion;
        const gate = evaluateModHostGate(
          await detect(),
          surface.minHostVersion,
          harnessDisplayName(harness),
        );
        if (!gate.ok) throw new ToolkitError(gate.message ?? 'mod host gate', 'host-version');
        if (gate.warning) warnings.push(gate.warning);
      }
    }

    const projectPath = project.path;

    // 管线①：插件包（含 mods-only——mods 是插件的一种）全局安装
    // （幂等两步 CLI，无 manifest 包在 marketplace 副本合成）+ 项目启用；
    // 项目插件位零副本。
    const pluginTargets = isPluginPack(pack) ? this.pipelineTargets(pack) : [];
    for (const { surface } of pluginTargets) {
      // 外部市场来源：按该市场身份安装（编排唯一处 = installPluginPack）
      await installPluginPack(surface, pack);
      await surface.setProjectEnabled(projectPath, pack.name, true, marketIdOf(pack.dir));
    }

    const recPath = recordPathFor(projectPath, pack.id);
    const existing = await readRecordHealed(projectPath, pack.id);
    const record: ToolkitRecord = existing ?? {
      packId: pack.id,
      provenance: pack.provenance,
      sourceRoot: pack.sourceRoot,
      sourceDir: pack.dir,
      enabledAt: new Date().toISOString(),
      files: {},
    };
    let recordChanged = existing === null;

    const plan = await buildFilePlan(projectPath, pack);
    for (const item of plan) {
      const destAbs = path.join(projectPath, ...item.rel.split('/'));
      const expected = record.files[item.rel];
      if (expected !== undefined) {
        // 本包写入过：缺失补回；在（可能被改写）则绝不覆盖——改写保护。
        if (!(await fileExists(destAbs))) {
          await mkdir(path.dirname(destAbs), { recursive: true });
          await cp(item.src, destAbs);
        }
        continue;
      }
      if ((await hashFile(destAbs)) === 'missing') {
        await mkdir(path.dirname(destAbs), { recursive: true });
        await cp(item.src, destAbs);
        record.files[item.rel] = await hashFile(item.src);
        recordChanged = true;
      }
      // 目标已存在且非本包记录 → 用户文件：append-only，不覆盖不记账。
    }

    // 记录文件 = 文件管线的落盘账本（改写保护 + 禁用按 checksum 删除）。
    // 只有向项目落文件的包才需要：插件包的生效链在全局安装记录 +
    // 项目启用（computeEnabled 对其不读记录），weave-only 包走
    // meta/effective——两者均不落 `.weave/toolkit/`；存量旧账本顺手清除。
    if (plan.length > 0) {
      if (recordChanged) {
        await mkdir(path.dirname(recPath), { recursive: true });
        await writeFile(recPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
      }
    } else if (existing) {
      await rm(recPath, { force: true });
    }

    // 管线③：weave 规则成分按项目开关（D3：写 meta.plugins.enabled，
    // 不再 flip 全局 plugin_states——串项目修复）。
    if (pack.weavePack) {
      setProjectEnabled(project, pack.id, true, { projects: this.deps.projects });
    }

    this.rememberEnabled(project, pack.id, true);
    // meta 刚被改写：重取行读 effective（row.meta 是注册时快照）
    return { pack: await this.packInfo(this.requireProject(projectId), pack), warnings };
  }

  /** 幂等禁用：表面/解包文件按 checksum 删除（改写保留），记录删除；插件包
   * 只关项目启用，全局安装保留。 */
  async disable(projectId: number, packId: string, sourceRoot?: string): Promise<ToolkitToggleResult> {
    const project = this.requireProject(projectId);
    const pack = await this.resolvePack(packId, sourceRoot);
    await this.applyDisabled(project, pack);
    return { pack: await this.packInfo(this.requireProject(projectId), pack), warnings: [] };
  }

  /** disable/uninstall 共用清理（与原 disable 主体逐段等价）：表面文件按
   * checksum 删除（改写保留）、插件关项目启用、weave 关 meta、清启用索引。 */
  private async applyDisabled(project: ProjectRow, pack: ToolkitPack): Promise<void> {
    await this.removePackFiles(project, pack, pack.sourceRoot);

    if (isPluginPack(pack)) {
      for (const { surface } of this.pipelineTargets(pack)) {
        await surface.setProjectEnabled(project.path, pack.name, false, marketIdOf(pack.dir));
      }
    }
    if (pack.weavePack) {
      setProjectEnabled(project, pack.id, false, { projects: this.deps.projects });
    }
    this.rememberEnabled(project, pack.id, false);
  }

  /** 卸载 = disable 全部清理 + 插件包从 harness 全局卸载（与宿主插件卸载
   * CLI 对齐；未安装由 surface 幂等吞掉；marketplace 源保留可重装）。
   * mod 宿主版本闸不适用（卸载不加载宿主）。 */
  async uninstall(projectId: number, packId: string, sourceRoot?: string): Promise<ToolkitToggleResult> {
    const project = this.requireProject(projectId);
    const pack = await this.resolvePack(packId, sourceRoot);
    await this.applyDisabled(project, pack);
    if (isPluginPack(pack)) {
      for (const { surface } of this.pipelineTargets(pack)) {
        // 逐 scope 卸（surface 内按各记录自己的 scope 发 CLI）——全局记录与项目记录
        // 一起摘掉，宿主才不会再把插件列为"已安装"。
        await surface.uninstall(pack.name, marketIdOf(pack.dir));
      }
    }
    return { pack: await this.packInfo(this.requireProject(projectId), pack), warnings: [] };
  }

  /** 文件管线清扫（disable 与 uninstall 共用）。 */
  private async removePackFiles(
    project: ProjectRow,
    pack: ToolkitPack,
    onlyFromSourceRoot?: string,
  ): Promise<void> {
    const recPath = recordPathFor(project.path, pack.id);
    const record = await readRecord(recPath);
    if (!record) return;
    if (onlyFromSourceRoot && path.resolve(record.sourceRoot) !== path.resolve(onlyFromSourceRoot)) return;

    const removed: string[] = [];
    for (const [rel, expected] of Object.entries(record.files)) {
      const abs = path.join(project.path, ...rel.split('/'));
      const current = await hashFile(abs);
      if (current === expected) {
        await rm(abs, { force: true });
        removed.push(rel);
      }
      // current === 'missing'：已消失；≠ expected：用户改写 → 保留（闸②）
    }
    await rm(recPath, { force: true });
    await pruneEmptyDirs(project.path, removed);
  }

  // ---- 内部：启用态计算 / meta 索引 / 包解析 ----

  private requireProject(projectId: number): ProjectRow {
    const project = this.deps.projects.getById(projectId);
    if (!project) throw new ToolkitError(`Project not found: ${projectId}`, 'not-found');
    return project;
  }

  private async resolvePack(packId: string, sourceRoot?: string): Promise<ToolkitPack> {
    // 变更类操作（启用/禁用/卸载）不吃缓存：宁可多扫一遍盘，也不能因为
    // 「10s 前扫过一次」就把刚落到盘上的包判成不存在。
    this.packsCache = undefined;
    const packs = (await this.allPacks()).filter((p) => p.id === packId);
    if (sourceRoot) {
      const match = packs.find((p) => path.resolve(p.sourceRoot) === path.resolve(sourceRoot));
      if (match) return match;
    }
    const builtin = packs.find((p) => p.provenance === 'builtin');
    const chosen = builtin ?? packs[0];
    if (!chosen) throw new ToolkitError(`Toolkit pack not found: ${packId}`, 'not-found');
    return chosen;
  }

  /**
   * 启用态 = 各成分事实的 AND：表面/解包成分看落盘，插件包看「全局已装 &&
   * 项目启用开」（批 3 判据），weave 成分看 D3 effective（项目覆盖
   * → 已同步未启用 → 回落全局）。
   * 读记录即触发存量项目副本自愈（读时清扫）。
   */
  private async computeEnabled(project: ProjectRow, pack: ToolkitPack): Promise<boolean> {
    const facts: boolean[] = [];
    const record = await readRecordHealed(project.path, pack.id);
    const plan = await buildFilePlan(project.path, pack);
    if (plan.length > 0) {
      let present = !!record;
      if (record) {
        for (const rel of Object.keys(record.files)) {
          if (!(await fileExists(path.join(project.path, ...rel.split('/'))))) {
            present = false;
            break;
          }
        }
      }
      facts.push(present);
    }
    if (isPluginPack(pack)) {
      const market = marketIdOf(pack.dir);
      for (const { surface } of this.pipelineTargets(pack)) {
        facts.push(
          (await surface.isInstalled(pack.name, market)) &&
            (await surface.readProjectEnabled(project.path, pack.name, market)),
        );
      }
    }
    if (pack.weavePack) {
      facts.push(effective(project, pack.id, { states: this.deps.states, defaultEnabled: false }));
    }
    return facts.length > 0 ? facts.every(Boolean) : false;
  }

  /** 该键已登记的安装 scope（读插件安装记录；UI 用来显示"装在哪一处"）。 */
  private async installedScopes(
    surface: PluginSurface,
    key: string,
  ): Promise<PluginScope[] | undefined> {
    const records = (await surface.readInstalled())[key];
    if (!records || records.length === 0) return undefined;
    const scopes = [...new Set(records.map((r) => r.scope ?? 'user'))] as PluginScope[];
    return scopes;
  }

  private async packInfo(project: ProjectRow, pack: ToolkitPack): Promise<ToolkitPackInfo> {
    const enabled = await this.computeEnabled(project, pack);
    // 市场身份判据的唯一实现（`market/identity.ts`）；内置包落 `<dataDir>/market/weave/`
    // 下 → 天然得出 `weave`，与市场列表的仓库名同形。
    const namespace = marketIdOf(pack.dir);
    // 键形由 harness 的 surface 拼（server 只给"包名 + 市场身份"）
    const pluginTarget = isPluginPack(pack) ? this.pipelineTargets(pack)[0] : undefined;
    const ccKey = pluginTarget
      ? pluginTarget.surface.pluginKey(pack.name, namespace)
      : undefined;
    const scopes =
      ccKey && pluginTarget ? await this.installedScopes(pluginTarget.surface, ccKey) : undefined;
    const info: ToolkitPackInfo = {
      ...pack,
      ...(namespace ? { namespace } : {}),
      enabled,
      installed: await this.computeInstalled(project, pack, enabled),
      ...(ccKey ? { key: ccKey } : {}),
      ...(scopes && scopes.length > 0 ? { scopes } : {}),
    };
    if (pack.weavePack) {
      const loaded = this.deps.plugins.list().find((p) => p.id === pack.id);
      if (loaded) {
        info.weave = {
          status: loaded.status,
          ruleCount: loaded.ruleCount,
          ...(loaded.error ? { error: loaded.error } : {}),
        };
      }
    }
    return info;
  }

  /**
   * 安装态（市场「安装/已装」判定）：插件包看 harness 全局安装记录；
   * weave 成分随扫描源热载无安装概念；表面包看本项目落盘账本（启用即已装）。
   */
  private async computeInstalled(
    project: ProjectRow,
    pack: ToolkitPack,
    enabled: boolean,
  ): Promise<boolean> {
    if (pack.weavePack && !isPluginPack(pack)) return true;
    if (isPluginPack(pack)) {
      const targets = this.pipelineTargets(pack);
      if (targets.length > 0) {
        const installed = await Promise.all(
          targets.map(({ surface }) => surface.isInstalled(pack.name, marketIdOf(pack.dir))),
        );
        return installed.every(Boolean);
      }
    }
    return enabled || !!(await readRecordHealed(project.path, pack.id));
  }

  private enabledIndex(project: ProjectRow): string[] {
    const meta = this.deps.projects.getMeta(project.id);
    const toolkit = meta?.['toolkit'];
    const enabled = toolkit && typeof toolkit === 'object' ? (toolkit as Record<string, unknown>)['enabled'] : undefined;
    return Array.isArray(enabled) ? enabled.filter((x): x is string => typeof x === 'string') : [];
  }

  private rememberEnabled(project: ProjectRow, packId: string, on: boolean): void {
    const current = new Set(this.enabledIndex(project));
    if (on) current.add(packId);
    else current.delete(packId);
    this.deps.projects.setMeta(project.id, { toolkit: { enabled: [...current].sort() } });
  }

  /** meta 索引自愈到事实（读侧以落盘/级联为准，索引只跟随）。 */
  private async healMeta(project: ProjectRow, infos: ToolkitPackInfo[]): Promise<void> {
    const actual = [...new Set(infos.filter((i) => i.enabled).map((i) => i.id))].sort();
    const indexed = [...new Set(this.enabledIndex(project))].sort();
    // 已从扫描面消失但仍被索引的 id 保留在索引里（市场资源暂离线时不误清）。
    const visible = new Set(infos.map((i) => i.id));
    const merged = [...new Set([...indexed.filter((id) => !visible.has(id)), ...actual])].sort();
    if (merged.join('\n') !== indexed.join('\n')) {
      this.deps.projects.setMeta(project.id, { toolkit: { enabled: merged } });
    }
  }

  /** 该包的插件管线目标（deps 可覆盖安装面；缺省经 registry 取）。 */
  private pipelineTargets(pack: ToolkitPack): Array<{ harness: Harness; surface: PluginSurface }> {
    return pluginTargetsOf(pack).map(({ harness, surface }) => ({
      harness,
      surface: this.deps.pluginSurfaces?.[harness] ?? surface,
    }));
  }

  /** 幂等清理项目插件位残留（宿主不加载的死数据，清理不改变任何加载行为）。 */
  async cleanupLegacyCopies(projectId: number): Promise<{ removed: string[] }> {
    const project = this.requireProject(projectId);
    return cleanupLegacyCopies(project.path);
  }
}
