/**
 * plugins / pluginState / detect 面
 */

import type { EnableOverride, Harness } from '@weavecode/core';

/**
 * 插件**启用态**槽：只读/写「某 harness 的插件是否启用」，不含安装与市场
 * （那些在 `plugins` 槽）。Codex 无安装/市场面但有启用态（config.toml），
 * 故启用态单独成槽——路由可枚举本槽，不再写 `if (runtime === 'claude')`。
 */
export interface PluginStateSurface {
  /** 读全局启用态 map（键 = 注册键或插件名，值 = 是否启用）；缺失/损坏 → 空对象。 */
  readGlobalEnabled(): Promise<Record<string, boolean>>;
  /** 写单键（其余键保留；文件可创建）。 */
  writeGlobalEnabled(key: string, enabled: boolean): Promise<void>;
}


/** detect 返回结构（批 5 定）：harness 标识 + `dir` 下是否命中其标记。 */
export interface DetectResult {
  harness: Harness;
  present: boolean;
}

/** 探测策略——scan/status 认 harness 标记，批 5 消费（scan/status/meta 三处）。 */
export interface Detector {
  /** 识别标记（如 `.claude` / `CLAUDE.md`）。 */
  markers: readonly string[];
  /** `dir` 下是否命中该 harness 标记。 */
  present(dir: string): boolean;
  /** 执行探测并返回结果。 */
  detect(dir: string): DetectResult;
}

/** installed_plugins.json（schema v2）单键值：安装记录数组（每键可多版本）。 */
export interface InstalledPluginRecord {
  scope?: PluginScope;
  installPath?: string;
  version?: string;
  installedAt?: string;
  lastUpdated?: string;
  /** project 记录的所属项目（project-scope 卸载按它定 cwd——宿主按 cwd 匹配）。 */
  projectPath?: string;
}

/** 安装 scope（宿主三分：user / project / local）——每条安装记录按自己的 scope 卸。 */
export type PluginScope = 'user' | 'project' | 'local';

/** 已安装插件包（全局 skill/plugin 聚合与全局文件树归属消费）。 */
export interface InstalledPluginPack {
  /** 注册键 `<name>@<marketplace>`。 */
  pluginKey: string;
  name: string;
  market: string;
  /** 安装目录（绝对路径）。 */
  installPath: string;
  description?: string;
}

/** 全局安装结果（幂等命中已装时同样返回）。 */
export interface PluginInstallInfo {
  /** 注册键 = `<name>@<marketplace>`。 */
  key: string;
  /** 调用前已装（幂等短路，未跑安装链）。 */
  alreadyInstalled: boolean;
  scope?: string;
  /** 插件缓存目录（installed_plugins.json 的 installPath）。 */
  installPath?: string;
  version?: string;
}

/**
 * 市场身份：**外部市场导入**的包按它自己所属的市场安装（键形 `<name>@<market>`），
 * 不占 weave 的自建市场。缺省（不带）= weave 自己的包（内置包 / SPI 插件）→
 * 走自建市场 `@weave`。
 */
export interface MarketplaceRef {
  /** 市场名 = CC 键 `<name>@<market>` 的后半段（如 `claude-code-playground`）。 */
  name: string;
  /** 市场目录（内含 `.claude-plugin/marketplace.json`）；仅 globalInstall 消费。 */
  dir?: string;
}

export interface GlobalInstallOptions {
  /** 插件名覆盖（缺省读 srcDir 的 `.claude-plugin/plugin.json`）。 */
  name?: string;
  /** 无 manifest 包在 marketplace 目标副本合成最小 plugin.json 用（不写源目录）。 */
  version?: string;
  description?: string;
  /** 市场身份：给出即按该市场安装（缺省走 weave 自建市场）。 */
  marketplace?: MarketplaceRef;
}

/**
 * 插件安装与启用面（批 3）：harness 的「全局安装 + 项目启用」知识全部收在
 * 实现（`claude/plugins.ts`）——marketplace/installed_plugins/项目 settings
 * 的路径与键形不外泄，server 只经本接口编排（H1-H5 结论见
 * docs/plan/cc-plugin-verification.md）。
 */
export interface PluginSurface {
  /** 项目插件位（绝对路径）。宿主不扫描该目录——仅存量副本与清理语义消费。 */
  projectPluginDir(projectPath: string): string;
  /** 注册键 `<name>@<marketplace>`（键形是 harness 知识，实现期就已定，不外泄给
   *  调用方拼装）；`market` 缺省 = weave 自建市场。 */
  pluginKey(name: string, market?: string): string;
  /** `pluginKey` 的逆运算。与拼装点成对——键形知识只留同一处，服务端与 web 都
   *  不得自己 split `@`。`market` = 插件的 namespace（市场身份）。 */
  parsePluginKey(key: string): { name: string; market: string };
  /** 全局安装（两步 CLI 链；幂等：已装直接返回安装信息）。 */
  globalInstall(srcDir: string, opts?: GlobalInstallOptions): Promise<PluginInstallInfo>;
  /** 读 installed_plugins.json 的插件映射（缺失/损坏 → 空对象）。 */
  readInstalled(): Promise<Record<string, InstalledPluginRecord[]>>;
  /** 插件是否已全局安装（`market` 缺省 = weave 自建市场）。 */
  isInstalled(name: string, market?: string): Promise<boolean>;
  /** 卸载（与 harness CLI 对齐；幂等——未安装直接返回；marketplace 源保留）。
   *  逐 scope 卸：每条安装记录按**它自己的** scope 删（全局记录 `--scope user`、
   *  项目记录 `--scope project`）——漏删的残留记录会让宿主继续列出"已安装"。 */
  uninstall(name: string, market?: string): Promise<void>;
  /** 注销市场（按注册时的落点路径反查注册名；幂等——未注册直接返回）。
   *  **宿主语义：连带级联卸载该市场的全部插件（含其数据）**——调用方须先过
   *  破坏性确认。server 只传市场目录这一语义参数，known_marketplaces 的文件
   *  位置、名键、CLI 子命令都是 harness 自己的表示法。 */
  removeMarketplace(marketDir: string): Promise<void>;
  /** 项目 settings 的 enabledPlugins（键 `name@<market>`；缺省 false）。 */
  readProjectEnabled(projectPath: string, name: string, market?: string): Promise<boolean>;
  /** 写项目 enabledPlugins 单键（其余键保留，文件可创建）。 */
  setProjectEnabled(
    projectPath: string,
    name: string,
    enabled: boolean,
    market?: string,
  ): Promise<void>;
  /** 全局 settings 的 enabledPlugins 全量读（键为 `name@marketplace`）。 */
  readGlobalEnabled(): Promise<Record<string, boolean>>;
  /** 全局 settings 单键写（其余键保留，文件可创建）。 */
  writeGlobalEnabled(key: string, enabled: boolean): Promise<void>;
  /** 插件可装/可启用档位（installScopes 数据行；行行携带于 ToolStateRow）。 */
  pluginScopes(): readonly PluginScope[];
  /** 三档 enabledPlugins 覆写读（local > project > user 链原料；键 = 注册键；
   *  未列 = 无覆写 = inherit——区别于显式 false）。 */
  readEnabledOverrides(
    projectPath: string,
  ): Promise<Record<PluginScope, Record<string, boolean>>>;
  /** 写某档覆写（'on'/'off' 写单键；'inherit' 删该档键 = 回落下一档；
   *  其余键保留，文件可创建）。 */
  setEnabledOverride(
    projectPath: string,
    scope: PluginScope,
    key: string,
    state: EnableOverride,
  ): Promise<void>;
  /**
   * 插件包清单相对路径（如 `.claude-plugin/plugin.json`）；缺省 = 该 harness
   * 无插件包清单概念（toolkit 扫描按此识别 CC 原生包）。
   */
  packManifestFile?(): string;
  /**
   * 已安装插件包枚举（全局 skill/plugin 聚合消费）；缺省 = 无枚举面。
   */
  installedPacks?(home?: string): Promise<InstalledPluginPack[]>;
  /**
   * 宿主版本探测（mod 类插件包的启用闸）；缺省 = 无版本闸。
   */
  hostVersion?(): Promise<string | null>;
  /**
   * 宿主版本下限（mod 类插件包启用闸；与 hostVersion 成对，缺省 = 无版本闸）。
   */
  readonly minHostVersion?: readonly number[];
}
