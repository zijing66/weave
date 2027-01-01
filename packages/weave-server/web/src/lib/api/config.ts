/** harness 配置文件域（资源管理 · 配置视图）：词表、视图状态与写入口。 */

import type { Harness } from '@weavecode/core/harness';
import { apiFetch } from './client';

export type ConfigFileId = 'user' | 'project' | 'projectLocal' | 'global';

/** 词表一条（键形/说明/枚举全归 harness 的 config 槽，web 只渲染）。 */
export interface ConfigKeySpec {
  key: string;
  group: string;
  type: string;
  options?: string[];
  default?: string;
  description: string;
  scope: 'any' | 'managed' | 'user' | 'project' | 'local' | 'global';
  deprecated?: boolean;
  nested?: boolean;
  /** 值的容器形状：map = 键名由用户起（模型名、插件 ID），array = 有序列表。 */
  shape?: 'map' | 'array';
  /** 值（map）/ 元素（array）是对象时的字段。 */
  fields?: ConfigFieldSpec[];
  /** 值（map）/ 元素（array）是标量时的类型与枚举；有 `fields` 时以字段为准。 */
  valueType?: string;
  valueOptions?: string[];
}

/** 对象值的一个字段（控件文法与顶层键同一套）。 */
export interface ConfigFieldSpec {
  name: string;
  type: string;
  options?: string[];
  description?: string;
}

export interface ConfigEnvVarSpec {
  name: string;
  description: string;
  kind: 'string' | 'boolean' | 'number' | 'list' | 'enum' | 'path';
  options?: string[];
}

export interface ConfigCatalogResponse {
  /** false = 该 harness 还没有 config 槽，面板渲染占位。 */
  supported: boolean;
  harness: Harness;
  file: ConfigFileId;
  /** 活文件的表示格式（raw 视图的编辑语言；supported:false 时缺省）。 */
  rawFormat?: 'json' | 'toml';
  files: { id: ConfigFileId; profiles: boolean }[];
  groups: string[];
  keys: ConfigKeySpec[];
  envVars: ConfigEnvVarSpec[];
}

export interface ConfigProfileMeta {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** 一份配置的完整状态：活文件最新内容 + 快照 + 漂移 + 备份。 */
export interface ConfigView {
  harness: Harness;
  file: ConfigFileId;
  path: string;
  exists: boolean;
  values: Record<string, unknown>;
  managedKeys: string[];
  /** 数组里的 weave 托管条目（weave init 加的规则）——只有这几行只读。 */
  managedEntries: Array<{ path: string; entry: string }>;
  profiles: ConfigProfileMeta[];
  activeId: string | null;
  /** 活文件当前内容（与 `activeText` 比即漂移）。 */
  liveText: string;
  activeText: string | null;
  drifted: boolean;
  backups: string[];
}

/** 表单的一次改动：点号路径 → 落值 / 删键。 */
export interface ConfigUpdate {
  path: string;
  value?: unknown;
  remove?: boolean;
}

/** 对比目标的原文（草稿 vs 目标，两侧文本由 server 序列化）。 */
export interface ConfigCompareResponse {
  text: string;
}

export interface ConfigModelOption {
  id: string;
  name?: string;
  createdAt?: string;
}

export interface ConfigModelsResponse {
  models: ConfigModelOption[];
  baseUrl: string;
  /** 凭据验没验过：ok = 网关真应答了 / set = 有凭据但没验 / none = 无凭据。 */
  credential: 'ok' | 'set' | 'none';
}

/** 网关档案的模型清单一条（harness 无关中立形状；id 可含 `[1m]` 组后缀）。 */
export interface GatewayModelRow {
  id: string;
  name?: string;
  tier?: string;
}

/** 具名网关档案（多份来回切换；凭据回填本人界面，同 gateway.current 口径）。 */
export interface GatewayEntryRow {
  id: string;
  name: string;
  baseUrl: string;
  /** 档案存的 key（回填本人界面编辑器；掩码显示）。 */
  authToken: string;
  /** 档案存的线格式。 */
  wireFormat: string;
  /** 模型列表 URL 精确覆写（可选）。 */
  modelsUrl?: string | null;
  /** 档案绑定的默认模型（null = 未绑定）。 */
  model: string | null;
  /** 模型清单（激活时整组投影；null = 未录清单）。 */
  models: GatewayModelRow[] | null;
  active: boolean;
}

/** 初始化三/四步的一条（server 按能力面派生；表单数据随行下发，web 不猜）。 */
export interface SetupStep {
  id: 'install' | 'authGateway' | 'permissions' | 'general';
  state: 'ok' | 'pending' | 'fail' | 'unsupported';
  version?: string | null;
  detail?: string | null;
  reason?: string | null;
  /** 安装步：官方安装命令与官网（安装知识归 harness 包，web 零分支）。 */
  install?: { command: string; website: string };
  /** 登录与网关步：官方认证态（null = 该 harness 无认证闸）。 */
  auth?: {
    state: 'ok' | 'pending' | 'unsupported';
    detail: string | null;
    reason: string | null;
    /** 官方登录命令（如 codex login）；null = 起宿主按提示登录。 */
    loginCommand: string | null;
    /** ok 走的是自定义网关而非官方登录（显示区分）。 */
    viaGateway: boolean | null;
    /** 官方路活检测能力位（真探针在 /harness-config/auth-check）。 */
    canCheckOfficial: boolean;
    /** 网关路活检测能力位。 */
    canCheckGateway: boolean;
    /** 官方模型列表拉取能力位。 */
    canFetchOfficialModels?: boolean;
  } | null;
  /** 登录与网关步：自定义网关（null = 无网关面）。 */
  gateway?: {
    state: 'ok' | 'pending';
    detail: string | null;
    file: ConfigFileId;
    /** 支持项目级覆盖的档位（null = 该 harness 网关为全局配置）。 */
    projectFile: ConfigFileId | null;
    wireFormats: { id: string; label: string }[];
    defaultWireFormat: string;
    /** 档案清单的多模型词表（槽位制 / 逐项制 / 单值制三形态；web 逐面渲染零 harness 名）。 */
    modelSlots: { id: string; label: string; optional?: boolean; supportsName?: boolean }[] | null;
    modelFields: ConfigFieldSpec[] | null;
    singleModelField: boolean;
    gateways: GatewayEntryRow[];
    /** 反向识别的现行网关（表单预填；null = 没配）。 */
    current: { baseUrl: string; authToken: string; wireFormat?: string } | null;
    /** 通用网关表（跨 harness 共享，保存档案时采集）：小下拉框一键代入。 */
    shared: Array<{ id: string; name: string; baseUrl: string; authToken: string; wireFormat?: string; modelsUrl?: string }>;
    /** 项目视图才有：用户级档的全局网关态（只读展示）。 */
    user?: { state: 'ok' | 'pending'; current: { baseUrl: string; authToken: string; wireFormat?: string } | null } | null;
  } | null;
  /** 默认权限步（可选；null = 该 harness 无权限面，步不出现在 steps 里）。 */
  permissions?: {
    state: 'ok' | 'pending';
    /** 可选步标记（不挡 next）。 */
    optional: boolean;
    file: ConfigFileId;
    /** 支持项目级覆盖的档位（null = 该 harness 权限为全局配置，项目视图只读）。 */
    projectFile: ConfigFileId | null;
    /** 项目档未设，继承全局档（项目视图按已完成）。 */
    inherited?: boolean;
    /** 全局档现值（项目视图继承时展示；null = 全局也未配 / 对不上词表）。 */
    globalCurrent?: string | null;
    /** 档位词表（label/description 英文原文，web 只渲染）。 */
    modes: { id: string; label: string; description?: string }[];
    recommended: string;
    /** 现配置落在哪个档（null = 未配置或对不上词表）。 */
    current: string | null;
  } | null;
}

export interface SetupStepsResponse {
  harness: Harness;
  steps: SetupStep[];
}

/** 升级检测回执（仅提示，不强制更新）。 */
export interface HarnessInstallLatest {
  harness: Harness;
  installed: boolean;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
}

/** 一键安装回执。 */
export interface HarnessInstallResult {
  ok: boolean;
  harness: Harness;
  version: string | null;
  exitCode: number | null;
  timedOut?: boolean;
  output?: string;
  error: string | null;
}

/** 权限子面动作回执：apply/reset 两拍。 */
export interface PermissionsActionResponse {
  requiresConfirm?: boolean;
  file?: ConfigFileId;
  before?: string;
  after?: string;
  ok?: boolean;
  current?: string | null;
  values?: Record<string, unknown>;
}

export interface GatewayApplyResponse {
  ok: true;
  file: ConfigFileId;
  values: Record<string, unknown>;
  configured: { state: 'ok' | 'pending'; detail?: string };
}

export interface GatewayStoreResponse {
  activeId: string | null;
  gateways: Array<{
    id: string;
    name: string;
    baseUrl: string;
    authToken: string;
    wireFormat: string;
    model?: string | null;
    models?: GatewayModelRow[] | null;
    createdAt: string;
  }>;
}

/** 写前预览：apply dry-run 的逐档 before/after 文本段（before===after 的段被剔除）。 */
export interface GatewayPreviewResponse {
  sections: Array<{ file: ConfigFileId; before: string; after: string }>;
}

/** 网关动作回执：save 回 gateway（upsert 后的条目），activate/reset/apply 回落盘结果，
 * preview 回 sections。 */
export type GatewayActionResponse = { ok: true; gateway?: GatewayStoreResponse['gateways'][number] } &
  Partial<GatewayApplyResponse> &
  Partial<GatewayStoreResponse> &
  Partial<GatewayPreviewResponse>;

/** 待保存预览：updates 应用在活配置上的前后两份原文（格式归 harness，web 只摆）。 */
export interface ConfigPreviewResponse {
  before: string;
  after: string;
}

export const configApi = {
  // --- harness 配置文件（/harness-config/*） ---
  getConfigCatalog: (harness: Harness, file: ConfigFileId): Promise<ConfigCatalogResponse> =>
    apiFetch<ConfigCatalogResponse>(`/harness-config/catalog?harness=${harness}&file=${file}`),
  getHarnessConfig: (
    harness: Harness,
    file: ConfigFileId,
    projectId: number | null,
  ): Promise<ConfigView> => {
    const params = new URLSearchParams({ harness, file });
    if (projectId != null) params.set('projectId', String(projectId));
    return apiFetch<ConfigView>(`/harness-config?${params}`);
  },
  putConfigValues: (body: {
    harness: Harness;
    file: ConfigFileId;
    projectId: number | null;
    values: Record<string, unknown>;
  }): Promise<ConfigView> =>
    apiFetch<ConfigView>('/harness-config/values', { method: 'PUT', body: JSON.stringify(body) }),
  putConfigRaw: (body: {
    harness: Harness;
    file: ConfigFileId;
    projectId: number | null;
    text: string;
  }): Promise<ConfigView> =>
    apiFetch<ConfigView>('/harness-config/raw', { method: 'PUT', body: JSON.stringify(body) }),
  /** profile 生命周期：list/create/save/duplicate/rename/remove/activate/acceptDrift/restoreBackup。 */
  postConfigProfile: <T = ConfigView>(body: Record<string, unknown>): Promise<T> =>
    apiFetch<T>('/harness-config/profile', { method: 'POST', body: JSON.stringify(body) }),
  postConfigModels: (body: {
    harness: Harness;
    file: ConfigFileId;
    projectId: number | null;
    baseUrl?: string;
    apiKey?: string;
    authToken?: string;
    modelsUrl?: string;
    wireFormat?: string;
    /** 缺省 = 自定义网关/当前配置；official = 官方登录凭据。 */
    target?: 'gateway' | 'official';
    /** 'test' = 只验连通（不回清单）；缺省拉清单。 */
    mode?: 'test' | 'list';
    /** test 模式的探测模型。 */
    model?: string;
  }): Promise<ConfigModelsResponse> =>
    apiFetch<ConfigModelsResponse>('/harness-config/models', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  postConfigPreview: (body: {
    harness: Harness;
    file: ConfigFileId;
    projectId: number | null;
    values: Record<string, unknown>;
  }): Promise<ConfigPreviewResponse> =>
    apiFetch<ConfigPreviewResponse>('/harness-config/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 网关配置写盘（读档 → gateway 子面 apply/reset → 主档+sideEffects 落盘，走备份链）。
   * action：缺省 apply = 表单直配；save = 只存档案不激活；preview = 写前预览（不落盘）；
   * activate = 按档案一键激活（模型清单整组投影）；selectModel = 档案清单改默认位
   * （active 档案重放激活）；reset = 切回官方默认；list / remove = 档案管理。
   * 带 projectId = 项目级上下文（仅支持项目级覆盖的 harness）。 */
  postConfigGateway: (body: {
    harness: Harness;
    action?: 'apply' | 'save' | 'activate' | 'reset' | 'list' | 'remove' | 'rename' | 'preview' | 'selectModel';
    file?: ConfigFileId;
    projectId?: number | null;
    id?: string;
    name?: string;
    baseUrl?: string;
    authToken?: string;
    model?: string;
    models?: GatewayModelRow[];
    wireFormat?: string;
    modelsUrl?: string;
  }): Promise<GatewayActionResponse> =>
    apiFetch<GatewayActionResponse>('/harness-config/gateway', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 权限子面动作（档位 apply / action:reset 清键；两拍确认，走备份链）。 */
  postConfigPermissions: (body: {
    harness: Harness;
    action?: 'apply' | 'reset';
    mode?: string;
    confirm?: boolean;
    projectId?: number | null;
  }): Promise<PermissionsActionResponse> =>
    apiFetch<PermissionsActionResponse>('/harness-config/permissions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 认证/连通活检测（步二折叠条展开时真跑一枪）：target = official / gateway。 */
  postConfigAuthCheck: (body: {
    harness: Harness;
    target: 'official' | 'gateway';
  }): Promise<{ reachable: boolean; authenticated: boolean }> =>
    apiFetch<{ reachable: boolean; authenticated: boolean }>('/harness-config/auth-check', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** 初始化进度条步骤（server 按能力面派生；状态即时探测）。 */
  getSetupSteps: (harness: Harness, projectId: number | null): Promise<SetupStepsResponse> => {
    const params = new URLSearchParams({ harness });
    if (projectId != null) params.set('projectId', String(projectId));
    return apiFetch<SetupStepsResponse>(`/harness-setup-steps?${params}`);
  },
  getHarnessInstallLatest: (harness: Harness): Promise<HarnessInstallLatest> =>
    apiFetch<HarnessInstallLatest>(`/harness-install-latest?harness=${encodeURIComponent(harness)}`),
  postHarnessInstall: (harness: Harness): Promise<HarnessInstallResult> =>
    apiFetch<HarnessInstallResult>('/harness-install', {
      method: 'POST',
      body: JSON.stringify({ harness }),
    }),
  /** 对比页取目标原文：target = live（磁盘）/ backup（backupId）/ profile（id）。 */
  postConfigCompare: (body: {
    harness: Harness;
    file: ConfigFileId;
    projectId: number | null;
    target: 'live' | 'backup' | 'profile';
    id?: string;
    backupId?: string;
  }): Promise<ConfigCompareResponse> =>
    apiFetch<ConfigCompareResponse>('/harness-config/profile', {
      method: 'POST',
      body: JSON.stringify({ ...body, action: 'compare' }),
    }),
};
