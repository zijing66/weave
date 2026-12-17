# C0 契约冻结：API 上下文与能力面子接口

> 2026-12-17 C0 产出，冻结后任何改动必须回到 C0 单点，不允许 lane 私改接口。
> 消费方：S1/S2/S3a/S3b1/S3b2/S4/H-claude/H-codex/H-agy/W/M1a/M1b。

## 1. 通用规则

### 1.1 参数与兼容读

- harness 维度统一字段名 `harness`：查询参数 `?harness=`，请求体 `harness`。
- 兼容读（P0/P1 期间保留，P2 清理）：请求体/查询参数缺 `harness` 时，按端点接受旧名：
  - 资源安装域（install / uninstall / mcp / builtin / update）：旧名 `agent`。
  - 插件域（plugins/state / plugins/uninstall）：旧名 `runtime`。
  - 同时给出 `harness` 与旧名且值不同 → `400 { "error": "Conflicting \"harness\" and legacy field" }`。
- 新接口不得新增别名；web 新调用一律只传 `harness`。
- 缺省不得回落 `claude`。缺省时按实体上下文派生：
  - 项目端点：读 `projectHarnesses(project.path)`（`.weave/config.yaml` 的 init 选择结果；无该文件的老项目由 `projectHarnesses` 回落注册表首个并带 `inferred`，属存量兼容）。
  - 项目已接入 harness 唯一 → 取它；多个且端点语义是「单 harness 操作」→ `400 Missing harness context`。
  - `/projects/:id/new-session` 缺省取项目已接入 harness 中**首个可启动**的；无已接入 → `400 Missing harness context`；有已接入但都起不了 → `501`。
  - 聚合读端点（`/global-file-assets`、`/projects/:id/skills/global*`）缺省 = 全部已注册 harness 的聚合（显式语义，不是默认某个 harness）；给出 `?harness=` 时只返回该 harness，非法值 `400`。
- 项目路径参数收敛：`/assets?path=`、`/widgets/fragment?project=` 优先收 `projectId`；旧参数保留兼容期，P2 删除。`/visualizations/fragment?path=` 的 `path` 是 fragment 绝对路径（白名单根判界），不是项目路径，保留 `path`、不加 `projectId`；`/global-file?path=` 与 `/fs/children?path=` 同样不是项目路径，保留路径；`/global-file` 可带 `?harness=` 显式限定归属。

### 1.2 错误响应形状

所有 400 / 409 / 501 响应体统一为：

```json
{ "error": "人类可读说明" }
```

状态语义：

| 状态 | 场景 |
| --- | --- |
| 400 | JSON/参数非法；`harness` 非法或缺失且无法派生；harness 缺少所请求的能力面（如无 capture/config/plugin 面）；scope 不合法 |
| 404 | 项目/会话/资产不存在 |
| 409 | harness 合法但未接入当前项目；资源冲突；重复实例冲突 |
| 501 | harness 已接入且合法但当前无法执行（`/new-session` 无可用可启动、交互式 resume 不支持、配置面未实现等） |

固定文案（便于测试断言）：

- 非法值：`Invalid "harness"`（查询/请求体统一；不再写 `Unknown harness` / `Unsupported agent` 变体）。
- 缺失且无法派生：`Missing harness context`。
- 未接入项目：`Harness "<harness>" is not enabled for this project`。
- 冲突旧字段：`Conflicting "harness" and legacy field`。

### 1.3 响应字段

- 所有返回目标 harness 的响应字段统一为 `harness`；存量 `agent` / `runtime` 响应字段在 S1/S2 一并改名，web 同步（W）。
- 多 harness 响应使用 `harnesses: Harness[]`（如 `/projects/:id/statusline` 的 `harnesses`）。
- 列表行（资产、更新、插件行、MCP 行、全局技能组、全局文件资产）每行带 `harness`。
- 不返回 `harness` 的端点（`/capabilities`、`/settings`、`/messaging/capabilities` 等）保持原形状。

## 2. 端点契约表

### 2.1 资源安装 / 市场域（S1 路由 + S2 实现）

| 端点 | 参数 | 兼容读 / 缺省派生 | 响应字段 | 错误语义 |
| --- | --- | --- | --- | --- |
| `POST /projects/:id/install` | body `harness`、`category`、`name`、`scope`、`sourceDir`/`sourceFile`/`mcpConfig`/`version`/`description` | 兼容 `agent`；缺省按项目已接入 harness 派生（唯一才取，否则 400）；项目不存在且 `needsProjectPath=false` 时 `harness` 必填 | `201 { category, name, scope, harness, path? , key?, alreadyInstalled? }` | 非法 400；已装冲突 409；无能力面 400 |
| `POST /projects/:id/uninstall` | body `harness`、`category`、`name`、`scope` | 兼容 `agent`；缺省派生规则同上 | `200 { ok: true }` | 非法 400；未配置 404 |
| `POST /projects/:id/mcp/builtin` | body `harness`、`name` | 兼容 `agent`；缺省派生规则同上 | `201 { category: 'mcp', name, scope: 'user', harness }` | 非法 400；未知内置 404；无 user scope 400 |
| `POST /projects/:id/update` | body `harness`、`category`、`name`、`scope` | 兼容 `agent`；缺省派生规则同上 | `200 { ok: true, category, name, scope, harness }` | 非法 400 |
| `GET /projects/:id/updates` | 无 | 无 | rows 每行 `harness`（原 `agent`） | — |
| `POST /projects/:id/sync-all` | 无 | 无 | `updated[]` 每行 `harness`（原 `agent`） | — |
| `GET /projects/:id/mcp` | 无 | 无 | `rows[]` 每行 `harness` | — |
| `GET /projects/:id/mcp/enable`（若补读） | query `harness` | 缺省派生（唯一才取，否则 400） | `{ overrides, enableAll, harness }` | 非法 400；无覆写面 400 |
| `PUT /projects/:id/mcp/enable` | body `harness`、`name`、`state`（on/off/inherit） | 缺省派生（唯一才取，否则 400） | `200 { ok: true, harness }` | 非法 400；无覆写面 400 |
| `PUT /projects/:id/plugins/state` | body `harness`、`key`、`scope`、`state` | 兼容 `runtime`；缺省派生（唯一才取，否则 400） | `200 { ok: true, harness }` | 非法 400；该 harness 无插件面 400 |
| `POST /projects/:id/plugins/uninstall` | body `harness`、`key` | 兼容 `runtime`；缺省派生（唯一才取，否则 400） | `200 { ok: true, harness }` | 非法 400；无插件面 400 |
| `GET /projects/:id/plugins/state` | 无 | 无 | `rows[]` 已带 `harness` | — |

### 2.2 全局资产 / 技能 / 状态栏 / 文件（S1 路由 + S2 实现）

| 端点 | 参数 | 兼容读 / 缺省 | 响应字段 | 错误语义 |
| --- | --- | --- | --- | --- |
| `GET /projects/:id/skills/global` | query `harness` 可选 | 缺省 = 全部已注册 harness 聚合；给出即过滤 | `groups[]` 每组带 `harness`、`source`、`label`、`skills`、`pluginKey?`、`namespace?`、`enabled?`、`description?` | 非法 400 |
| `GET /projects/:id/skills/global/files` | query `harness` 可选、`source`、`name`、`pluginKey?` | 缺省按 `source` 归属解析；给出 `harness` 必须与 `source` 一致 | `{ files, harness }` | 非法/不一致 400；不存在 404 |
| `GET /projects/:id/skills/global/file` | query `harness` 可选、`source`、`name`、`pluginKey?`、`path` | 同上 | `{ path, content, size, harness }` | 非法 400；不存在 404 |
| `GET /global-file-assets` | query `harness` 可选 | 缺省 = 全部已注册 harness 聚合；给出即过滤 | `{ assets: AssetEntry[], home }`，每行带 `harness` | 非法 400 |
| `GET /global-file` | query `path`、`harness` 可选 | 缺省按路径归属解析 harness；给出必须匹配归属 | `{ path, content, size, harness }` | 非法 400；不存在 404 |
| `GET /projects/:id/statusline` | query `harness` 可选 | 缺省 = 项目已接入 harness 全量；给出必须已接入 | `{ config, script, globalConfig, facts, harnesses }` | 非法 400；未接入 409 |
| `PUT /projects/:id/statusline` | body config、query `harness` 可选 | 同上 | `{ ok: true, harnesses }` | 非法 400；未接入 409 |
| `GET /statusline/global` | query `harness` 可选 | 缺省 = 全量（全局模板本身与 harness 无关）；给出即校验该 harness 有 statusline 面 | `{ config, harnesses? }` | 非法 400；无 statusline 面 400 |
| `PUT /statusline/global` | body config、query `harness` 可选 | 同上；自动同步按各项目自己的 harness 列表生成 | `{ ok: true }` | 非法 400；无 statusline 面 400 |
| `GET /assets` | query `projectId`（优先）或 `path`（兼容） | 项目实体上下文；无 harness 参数 | `{ projectId, projectPath, assets, home }`，`assets[]` 每行带 `harness`（harness 中立路径如 `.weave/plugins` 无此字段） | 缺项目 400；项目不存在 404 |
| `GET /visualizations/fragment` | query `path`（fragment 绝对路径）、`mtime?` | 无项目上下文（白名单根判界） | 原响应形状 | 缺/相对 path 400；越界 403 |
| `GET /widgets/fragment` | query `uri`、`harness`、`server`、`projectId`（优先）或 `project`（兼容）、`mtime?` | `harness` 必填 | 原响应形状 | 缺参数/非法 harness 400；server 未配置 404 |

### 2.3 会话 / 配置 / 采集域（S1 / S3a / S3b1）

| 端点 | 参数 | 缺省派生 | 响应字段 | 错误语义 |
| --- | --- | --- | --- | --- |
| `POST /projects/:id/new-session` | body `harness` 可选、`worktree?`、`target?`、`title?`、`executionMode?` | 缺省取项目已接入 harness 中首个可启动；无已接入 → 400；有已接入但都起不了 → 501 | `{ harness, ... }` | 非法 400；未接入 409；起不了 501 |
| `GET /harness-setup-steps` | query `harness` 必填、`projectId?` | 无 | 原响应形状 + `harness` | 缺失/非法 400 |
| `GET /harness-config/catalog` | query `harness` 必填、`file?` | 无 | `{ supported, harness, file, rawFormat, files, groups, keys, envVars }`；无 config 面 → `{ supported: false, harness }` | 缺失/非法 400；无面 200 supported:false |
| `GET /harness-config` | query `harness` 必填、`file` 必填、`projectId?` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `PUT /harness-config/values` | body `harness` 必填、`file`、`projectId?`、`values` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `PUT /harness-config/raw` | body `harness` 必填、`file`、`projectId?`、`raw` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `POST /harness-config/profile` | body `harness` 必填、`file`、`projectId?`、`action` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `POST /harness-config/gateway` | body `harness` 必填、`projectId?`、action 字段 | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `POST /harness-config/permissions` | body `harness` 必填、`projectId?`、`mode` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `POST /harness-config/auth-check` | body `harness` 必填 | 无 | 原响应 + `harness` | 缺失/非法 400 |
| `POST /harness-config/models` | body `harness` 必填、`projectId?` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `POST /harness-config/preview` | body `harness` 必填、`file`、`projectId?` | 无 | 原响应 + `harness` | 缺失/非法 400；无面 501 |
| `GET /capture` | 无 | 无 | `{ rows: [{ harness, ... }] }` | — |
| `PUT /capture` | body `harness` 必填、`enabled` 必填 | 无 | `{ harness, ... }` | 非法 400；无 capture 面 400 |

### 2.4 会话控制 / 搜索 / 分享（实体上下文）

- `/sessions/:id/*`：harness 由会话事件/实例派生，不从请求体取；响应里已有 `harness` 的保持统一字段名。
- `/search`：不新增请求 harness 参数；结果项涉及 harness 的字段统一 `harness`（路径归属推断归服务端，S1）。
- `/shares/*`：会话分享按会话实体派生 harness；响应字段统一 `harness`。

## 3. 能力面子接口冻结（`packages/weave-harness/src/driver.ts`）

以下为 optional 增量；现有 driver 不强制实现，缺席即「不支持」：

```ts
interface NarrationSurface {
  createLineParser?(): (line: string) => NarrationText | null;
}

interface ResumeCommandSpec {
  launchEnv?(): Promise<Record<string, string>>;
  prepareLaunch?(): Promise<void>;
}

interface AssetSurface {
  globalFileAssetDirs?(): GlobalFileAssetDir[]; // { dir, category }：全局文件资产目录及其分类
  globalFileAssetFiles?(): string[];
  // 已有：mcpEnableScopes? / mcpEnableRead? / mcpEnableWrite?
}

interface GlobalFileAssetDir {
  dir: string;
  category: AssetCategory; // 'skill' | 'command' | 'agent' | 'helper' | 'settings' | 'mcp' | 'workflow' | 'rule' | 'output-style' | 'instructions' | 'plugin' | 'mods' | 'other'
}

interface ActivitySurface {
  stamp?(): string; // 活动面轻指纹（后台会话等文件面状态变化无 hook 事件，值变触发前端重拉）
}

interface PluginSurface {
  packManifestFile?(): string;
  installedPacks?(home?: string): Promise<InstalledPluginPack[]>; // home 缺省 = homedir()
  hostVersion?(): Promise<string | null>; // 宿主版本探测（mod 类插件包启用闸）
  readonly minHostVersion?: readonly number[]; // 宿主版本下限（与 hostVersion 成对）
}

interface InstalledPluginPack {
  pluginKey: string;
  name: string;
  market: string;
  installPath: string;
  description?: string;
}

interface LivenessSurface {
  pidOfEnv?(env: Readonly<Record<string, string>>): number | null;
}

interface ProvisionSurface {
  check?(bin: string): Promise<ProvisionCheck>;
  prewriteTrust?(projectPath: string): Promise<void>;
}

interface TranscriptProbeSurface {
  readonly harness: Harness;
  interruptMarkerAt?(tail: string): number | null;
  interruptMarkerEndsTail?(tail: string): boolean;
  modelAt?(tail: string): string | null;
  modeAt?(tail: string): string | null;
  effortAt?(tail: string): { level: string; at: string | null } | null;
  contextTokensAt?(tail: string): number | null;
  lastAssistantOutputAt?(tail: string): { at: string; outputTokens: number } | null;
  effortFromModelName?(model: unknown): string | null;
}

interface HarnessDriver {
  transcriptProbe?: TranscriptProbeSurface; // 非能力槽
}
```

`surfaces.ts` 访问器冻结：

（补充：core 表新增 `HARNESS_INSTRUCTION_COMPONENT`——指令文件归属的 init 组件开关，CLI 不再硬编码 harness→组件映射。）

```ts
transcriptProbeFor(harness): TranscriptProbeSurface | null
livenessSurfaceFor(harness): LivenessSurface | null
livenessSurfaces(): Array<{ harness: Harness; surface: LivenessSurface }>
mcpEnableSurfaceFor(harness): AssetSurface | null
resumeSpecFor(harness): ResumeCommandSpec | null
```

## 4. 预抽与预迁移（C0 已完成）

- `/capabilities` 路由块：`daemon/routes/market.ts` → `daemon/routes/capabilities.ts`（`handleCapabilitiesRoutes`），`daemon/server.ts` 加注册行。
- 响应构造：`install/capabilities.ts` → `install/harness-meta.ts`，删除旧文件；`install/__tests__/capabilities.test.ts` import 更新。
- `codex-toml` 引用点改从 `@weavecode/harness` 直引：`market.ts`、`src/index.ts`、`install/updates.ts`、`install/__tests__/codex-toml.test.ts`；`codexConfigFile` 落点 = `weave-harness/src/codex/mcp.ts`（默认 home，随 `@weavecode/harness` 导出），`codex/mcp.ts` 的 MCP 读写函数默认参数同取该路径。server 侧 `install/codex-toml.ts` 包装由 S2 删除。
