/**
 * config 面：配置文件、键词表、网关与权限
 */

import type { Harness } from '@weavecode/core';

/**
 * 配置档位：host 读配置文件的四个落点。`global` 指宿主单独放「全局 config」键的
 * 那个文件（claude = `~/.claude.json`，与 settings 文件不是一回事）。
 */
export type ConfigFileId = 'user' | 'project' | 'projectLocal' | 'global';

/** 一个档位的落点；`profiles` = 该档支持本地多份配置（快照/切换）。 */
export interface ConfigFileSpec {
  id: ConfigFileId;
  path(ctx: { projectPath: string | null; homedir: string }): string;
  profiles: boolean;
}

/**
 * 词表里的一条键。条目的**类型原文**（含枚举说明）来自官方文档，web 自己决定控件；
 * `options` 只是从类型文案里认出来的候选值，认窄了不致命（前端始终留手填口）。
 */
export interface ConfigKeySpec {
  key: string;
  /** 文档主题（分组表头）。 */
  group: string;
  type: string;
  options?: readonly string[];
  /** 文档默认值原文（展示用，不是结构化值）。 */
  default?: string;
  description: string;
  /** 该键在哪个文件生效；`managed` = 只在组织托管设置里认。 */
  scope: 'any' | 'managed' | 'user' | 'project' | 'local' | 'global';
  deprecated?: boolean;
  /** 由「Fields for」表补出的子字段（文档没有独立条目）。 */
  nested?: boolean;
  /**
   * 值的容器形状：`map` = 键名由用户起（模型名、技能名…，拼不成点号路径）、
   * `array` = 有序列表。有它时 `fields` / `valueType` + `valueOptions` 描述**值**。
   */
  shape?: 'map' | 'array';
  /** 值（map）/ 元素（array）是对象时，它有哪些字段。 */
  fields?: readonly ConfigFieldSpec[];
  /** 值（map）/ 元素（array）是标量时的类型与枚举；`fields` 非空则以字段为准。 */
  valueType?: string;
  valueOptions?: readonly string[];
}

/** 对象值的一个字段（`type` / `options` 与顶层键同文法，控件也同一套）。 */
export interface ConfigFieldSpec {
  name: string;
  type: string;
  options?: readonly string[];
  description?: string;
}

/** 数组里的一条 weave 托管条目：`path` 是数组的点号路径，`entry` 是那条的当前值。 */
export interface ConfigManagedEntry {
  path: string;
  entry: string;
}

/** `env` 块里可写的环境变量（值恒为字符串，`kind` 只决定输入控件）。 */
export interface ConfigEnvVarSpec {
  name: string;
  description: string;
  kind: 'string' | 'boolean' | 'number' | 'list' | 'enum' | 'path';
  options?: readonly string[];
}

export interface ConfigCatalog {
  groups: readonly string[];
  keys: readonly ConfigKeySpec[];
  envVars: readonly ConfigEnvVarSpec[];
}

/** 拉取模型列表使用的协议格式（决定鉴权头与 URL 候选）。 */
export type ModelFetchApiFormat = 'anthropic-messages' | 'google-generative-ai' | 'openai';

/** 网关配置子面的一个线格式（wireProtocol / wire_api 类键的候选；词表与 catalog 同源）。 */
export interface ConfigGatewayWireFormat {
  id: string;
  label: string;
  /** 该线格式对应的模型列表协议格式；缺省 openai（Bearer + /v1/models）。 */
  apiFormat?: ModelFetchApiFormat;
}

/**
 * 网关配置子面（首装引导/配置页网关步骤消费）：自定义网关的落档、键形、线格式
 * 词表与默认值、多文件副产物编排全是 harness 知识，归本面；server 只传语义参数
 * （baseUrl/key/model/wireFormat），web 只渲染表单——不写任何 harness 键形。
 * 缺席（undefined）= 该 harness 无网关引导（web 不出表单/步骤）。
 */
/** 网关档案的模型清单一条（harness 无关的中立形状；键形投影归 gateway 子面）。 */
export interface ConfigGatewayModel {
  /** 模型真名（落到各 harness 配置里的值）。 */
  id: string;
  /** 展示名（缺省 = 同 id）。 */
  name?: string;
  /**
   * 档位/角色标记（可缺席）：claude 的别名档（default/opus/sonnet/haiku/fable）、
   * agy 的默认模型位（'default'）。缺席 = 清单里的普通成员。
   */
  tier?: string;
}

/**
 * 默认权限子面：把「模型默认权限档」写进 harness 自己的配置文件（配置页向导的
 * 可选步，推荐档 = 全部权限）。档位词表、键形、投影全归 harness；`current`
 * 对不上词表（用户手配了别的组合）答 null，不猜档。
 */
export interface ConfigPermissionsSurface {
  /** 落哪个档（缺省态恒 'user'）。 */
  readonly file: ConfigFileId;
  /**
   * 项目级覆盖落点（可选）：项目档的权限键官方词表 scope any、项目档覆盖全局的
   * harness 才给（claude = 'project'、codex = 'project'；agy 无项目配置面缺席）。
   * 缺席 = 项目视图该步只读展示全局态。
   */
  readonly projectFile?: ConfigFileId;
  /** 档位词表（label/description 用英文原文，同配置面约定）。 */
  readonly modes: ReadonlyArray<{ id: string; label: string; description?: string }>;
  /** 推荐档 id（= 全部权限档）。 */
  readonly recommended: string;
  /** 现配置落在哪个档；未配置或组合对不上词表 = null。 */
  current(values: Record<string, unknown>): string | null;
  /** 纯函数投影：现值 + 档位 → 整档新值（未知键原样保留）。 */
  apply(values: Record<string, unknown>, mode: string): Record<string, unknown>;
  /** 清除：删本面写过的键，回宿主默认语义（纯函数）。 */
  reset(values: Record<string, unknown>): Record<string, unknown>;
}

export interface ConfigGatewaySurface {
  /** 表单落哪个档（agy = global / claude、codex = user）。 */
  readonly file: ConfigFileId;
  /**
   * 项目级覆盖落点（可选）：支持「项目档独立激活网关」的 harness 才给
   * （claude = 'project'，env 键 scope any、项目档覆盖全局）。缺席 = 不支持
   * 项目级（codex 的 PROJECT_LOCAL_CONFIG_DENYLIST 剥 model_provider——仓库
   * 内容不许决定凭据去向，官方安全裁决；agy 无项目配置面）。
   */
  readonly projectFile?: ConfigFileId;
  /** 线格式候选；>1 个 web 才出选择器。 */
  readonly wireFormats: readonly ConfigGatewayWireFormat[];
  readonly defaultWireFormat: string;
  /**
   * 模型槽位词表（可选，缺席 = 无槽位制）：档案清单逐档位落的键组（claude 的
   * 五档能力映射）。web 按它渲染槽位行，不写 harness 名。
   */
  readonly modelSlots?: ReadonlyArray<{
    id: string;
    label: string;
    optional?: boolean;
    /** false = 该槽没有独立显示名配置。 */
    supportsName?: boolean;
  }>;
  /** 逐模型字段 spec（可选，缺席 = 无逐项制）：喂 web 的逐项编辑器（agy）。 */
  readonly modelFields?: readonly ConfigFieldSpec[];
  /** 单值制标记（可选）：清单只作候选，激活只写一个模型键（codex）。 */
  readonly singleModelField?: boolean;
  /**
   * apply 的 sideEffects 会写哪些档（静态已知）：server 预读这些档现值作
   * `sideViews` 传入，供面在纯函数里做 side 档的合并投影（agy 的 settings 撤旧 modelProvider）。
   */
  readonly sideFiles?: readonly ConfigFileId[];
  /** 该档现值里网关配置好没有（进度条步骤判读；不猜——探不到给 pending）。 */
  configured(values: Record<string, unknown>): { state: 'ok' | 'pending'; detail?: string };
  /** 三参 + 线格式 → 合并后的整档值（纯函数，写盘归调用方；幂等，未知键原样保留）。 */
  apply(input: {
    view: Record<string, unknown>;
    baseUrl: string;
    authToken: string;
    model?: string;
    /** 模型清单整组投影（激活带清单的档案时给；缺席 = 只按 model 单值，旧行为）。 */
    models?: readonly ConfigGatewayModel[];
    /** side 档现值（只读输入；`sideFiles` 声明的档，server 预读）。 */
    sideViews?: Partial<Record<ConfigFileId, Record<string, unknown>>>;
    wireFormat: string;
  }): {
    values: Record<string, unknown>;
    /** 主档之外的副产物（agy 的 settings.json `modelProvider=gemini` 补写、claude
     * 的 `.claude.json` `hasCompletedOnboarding` 置位）：
     * `values` 是要并进该档现值**顶层的键**（浅合并后整档写），不是整档替身。 */
    sideEffects?: ReadonlyArray<{ file: ConfigFileId; values: Record<string, unknown> }>;
  };
  /**
   * 反向识别：从该档现值里读出正在用的自定义网关（网关表单预填/展示用——各
   * harness 落点不同，键形归本面）；null = 没配自定义网关。authToken 是用户自己
   * 配置文件里的值，回填到本人界面的表单不算泄露。
   */
  current?(values: Record<string, unknown>): {
    baseUrl: string;
    authToken: string;
    wireFormat?: string;
  } | null;
  /**
   * 切回官方默认：清掉网关键后的整档值（纯函数，键形归面——claude 删 env 四键、
   * codex 把 model_provider 指回 openai、agy 关 gateway.enabled）。官方凭据
   * （OAuth/登录态）不动，清完官方通道即恢复。
   */
  reset(view: Record<string, unknown>): {
    values: Record<string, unknown>;
    sideEffects?: ReadonlyArray<{ file: ConfigFileId; values: Record<string, unknown> }>;
  };
}

/** 模型列表接口返回的一条（字段名归 harness，web 只认 id/name）。 */
export interface ConfigModelOption {
  id: string;
  name?: string;
  createdAt?: string;
}

/** 官方登录的模型目录面：每个 harness 各自实现（官方 OAuth/CLI/本地目录）；server/web 只经本面。 */
export interface OfficialModelsSurface {
  list(input: { homedir?: string; timeoutMs?: number }): Promise<ConfigModelOption[]>;
}

/**
 * 配置面：一个 harness 的配置文件**词表 + 读写**。
 *
 * 为什么整块归 harness：文件落点、键形、哪些键是 weave 自己写进去的（改了就断
 * 采集/插件/statusline）、模型列表接口的文法，全是 harness 知识；server 只做
 * 存储、深路径合并与 HTTP 传输，web 只渲染词表。
 */
export interface ConfigSurface {
  readonly harness: Harness;
  /** 该 harness 的配置文件档位（project 档在 `projectPath` 缺省时路径无意义）。 */
  files(ctx: { projectPath: string | null; homedir: string }): ConfigFileSpec[];
  /** 某档可见的词表（`global` 档只列本档生效的键）。 */
  catalog(file: ConfigFileId): ConfigCatalog;
  /** 读该档的配置；文件不存在 → 空对象。`global` 档只回本档可见的键。 */
  read(file: ConfigFileId, ctx: { projectPath: string | null; homedir: string }): Promise<Record<string, unknown>>;
  /** 整体写（原子）：`global` 档只把可见键并回文件，其余键原样保留。 */
  write(
    file: ConfigFileId,
    ctx: { projectPath: string | null; homedir: string },
    values: Record<string, unknown>,
  ): Promise<void>;
  /**
   * weave 写进去的键（按当前值判，如 statusLine 只有指向 weave 脚本时才算）：
   * 表单里只读并指向对应面板——手改会把采集/插件/statusline 改坏。
   */
  managedKeys(values: Record<string, unknown>): readonly string[];
  /**
   * weave 写进数组里的条目（行级托管）：只有这些行只读，同一个数组里用户自己的行照常
   * 增删——按「整个数组」判会把 30 条用户规则一起锁死。
   */
  managedEntries(values: Record<string, unknown>): readonly ConfigManagedEntry[];
  /**
   * 模型列表（HTTP 调宿主自己的 API）。`baseUrl` / 凭据缺省时由实现从配置里取；
   * 传输在实现侧，server 只传语义参数。`homedir` 供实现解析配置里的相对路径
   * （codex 的 `model_catalog_json` 相对 CODEX_HOME）。`file` 让实现知道当前
   * 档位——项目档缺地址/凭据时可继承 user 档的 env（claude）。
   */
  models(input: {
    values: Record<string, unknown>;
    file?: ConfigFileId;
    homedir?: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    authToken?: string | null;
    /** 精确覆写模型列表 URL（与 cc-switch 的 modelsUrl 同义）。 */
    modelsUrl?: string | null;
    /** 网关表单当前选择的线格式 id；实现按自己的 wireFormats 映射到协议格式。 */
    wireFormat?: string | null;
    timeoutMs?: number;
    /** 'test' = 只验连通/凭据、不回清单（models 恒空）；缺省 'list'。 */
    mode?: 'test' | 'list';
    /** test 模式的探测模型（表单草稿值；实现可忽略）。 */
    probeModel?: string;
  }): Promise<{
    models: ConfigModelOption[];
    baseUrl: string;
    /** 凭据验没验过：`ok` = 网关真应答了 / `set` = 有凭据但没验（只按本地配置列清单）/ `none` = 无凭据。 */
    credential: 'ok' | 'set' | 'none';
  }>;
  /** 官方登录的模型列表（可选；缺席 = 该 harness 无官方模型拉取）。 */
  readonly officialModels?: OfficialModelsSurface;
  /** 活文件的表示格式（raw 视图的编辑语言；快照/漂移 diff 也按它渲染）。 */
  readonly rawFormat: 'json' | 'toml';
  /** 网关配置子面（可选）：缺席 = 该 harness 无网关引导。 */
  readonly gateway?: ConfigGatewaySurface;
  /**
   * 默认模型键位（可选）：模型配置步「写进配置」落在哪个档的哪个键（点号路径）。
   * `listFile` = 拉模型清单读哪个档（缺省同 `file`；agy 清单在 user 档、写入落
   * global 档）。缺席 = 该 harness 无程序化模型键（模型步 unsupported）。
   */
  readonly modelSetting?: {
    file: ConfigFileId;
    key: string;
    listFile?: ConfigFileId;
    /** 项目视图落哪个档（支持项目级网关覆盖的 harness 才给；缺省 = 无项目级）。 */
    projectFile?: ConfigFileId;
  };
  /**
   * 默认权限子面（可选）：缺席 = 该 harness 无持久化权限键（向导不出该步）。
   * 档位 = 键值组合，投影全归面（apply 纯函数），server/web 零键形。恒用户级档。
   */
  readonly permissions?: ConfigPermissionsSurface;
  /** 活文件原文 → 值对象（解析失败抛错，调用方给 400）。 */
  parseRaw(text: string): Record<string, unknown>;
  /** 值对象 → 活文件原文（write 落盘前的最后一跳，格式归 harness）。 */
  serializeRaw(values: Record<string, unknown>): string;
}
