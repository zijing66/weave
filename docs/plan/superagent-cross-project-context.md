# 超级代理跨项目上下文与文件引用设计计划（修订版）

> 状态：已按三路只读评估修订并覆盖落档（2026-12-30），**待用户实施指令，未经明确指令不动代码**。
> 已批准约束：① 首版不隐式削权、不新增只读 token，保留 superagent 既有写权限，只新增上下文与查询能力；② 出厂人设改为托管块写入，块外用户修改保留，并按该仓已接入的全部 harness 装配；③ 首轮可见先以 codex `precreate`（headless 新建会话）验证，其余 harness/启动形态如实标注「下一次可注入事件生效」；④ 接受扩展 harness `PathRefSpec` 抽象能力，由 claude/codex 各自实现绝对路径生成与识别，未支持者置灰。
> 关联计划：[Worktree 接入与合并闭环](worktree-delivery-closure.md)。文件名 `weave.json` 在本计划中特指**每会话元信息**，不代表仓库其他同名 manifest。

## 1. 需求与边界

超级代理仓新建会话时可选择关联的多个项目；每个会话有可修改、类似 Orca `bot.json` 的元信息；规则文件通过 weave 的会话上下文能力读取元信息，让会话知道如何访问自己的关联项目。选择文件时呈现跨关联项目的全局浏览器，保留现有文件引用弹窗的多选、搜索、行范围和预览体验，插入指向目标文件的**绝对路径引用**。超级代理 token/MCP 应能查询其他注册项目；项目列表支持过滤。

**区分超级代理宿主仓与会话主仓**：宿主仓是已登记为 `superagent` 的内置项目，仍是新会话归属与默认启动 cwd、选择器的固定入口；主仓是用户指定的本轮会话主要工作项目，只是上下文身份，不改变会话归属、实际 cwd 或权限，也不等于 Git 主分支。首版主仓定位到该项目的主工作区。

**关联项目只是选择器过滤与工作上下文，不是权限范围或沙箱**：增删关联不授予或撤销权限、不改变会话所属项目、不影响已有 MCP/shell/其他访问途径、不自动创建跨项目会话。服务端仍按 caller 既有授权、项目可用性与真实路径边界处理文件操作。普通会话路径引用行为不变。

文件选择器范围是**注册项目集合**（固定超级代理宿主仓 + 当前会话关联项目），不是开放整机任意文件浏览；但「可关联」与「可操作」分属两套判断：关联列表不限制既有权限，未关联也不构成拒绝理由，最终仍由 caller scope 与路径校验裁决。

## 2. 源码现状与评估发现（设计基线）

### 2.1 现有身份与范围语义（必须按实际规则实现）

- **普通项目 Bearer**：`server.ts` 只在路径匹配 `/projects/:id` 或 `/sessions/:id` 时校验归属；`POST /projects` 不在该闸内，现状可注册任意绝对目录并拿到新项目 token。普通项目的 `scopeProjects=[projectId]`。这是**既有写入口**，本计划不隐式收紧，但必须列入兼容清单并测试。
- **superagent 项目 Bearer**：`server.ts` 给 `scopeProjects = null`（不裁剪）；`repositories/projects.ts` 对无 scope 返回全量活跃项目；`GET /projects` 响应包含项目 `token`，MCP `list_projects` 后处理才剥离。
- **superagent 内置 MCP（local token）**：内建仓 MCP 默认写 `x-weave-local` 本机令牌（`rpg/provisioning-files.ts`），`weave-notify` 另带项目 Bearer；`server.ts` 命中本机认证后按 `local-token` 处理。local token 与 dashboard 会话都是**本机全权限**，不是只读。
- **联邦 peer**：`scopeProjects=null` 表示全部项目，数组为白名单；没有第二层项目 ACL 求交集。项目能否操作还受联邦服务白名单约束。
- **分享访客**：share cookie 只绑定单个 `shareId`，只能访问该分享会话的数据面，且可 POST 该分享的弹幕；不能查询项目列表、浏览项目文件、写会话配置或控制会话，不是「只读」可一概而论。
- 仓库**没有项目级 ACL 表**；`projectInScope()` 在无 ALS 上下文时恒为 true，只适用于内部作业/本机 caller，不能把分享或未知身份当全量权限。

### 2.2 必须修正的现状缺口

- `routes/path-refs.ts` 只有会话自身项目、无 caller scope 守卫；生成与识别都把 `path` 当会话项目相对路径，未检查 `targetProjectId`，旧路由也不校验 `kind` 非法值。
- 路径 containment 目前是词法级 `resolveWithinProject`；`project-files.ts` 的 `dir` 未做根 containment，`project-dir-layer.ts` 直接 `path.join` 后 `readdir`，`..`、symlink/junction 可越界；预览先 `realpath/stat` 后独立 `readFile`，存在 TOCTOU。
- `api-log.ts` 记录完整 `req.url` 且路径 query 未脱敏；未授权目标若把绝对路径放进 query/错误消息会泄露。
- `FilePicker`、`useFileSelection`、`useFilePreview` 以相对 `path` 作为选择/缓存键，跨项目同名文件会串预览、误判重复；`sessionId` 是必需入参。
- `GET /sessions/:id/ref` 要求已有 hook session 并能从最新事件判 harness；新会话（含 codex precreate 后、首事件前）无法用它生成表达式。
- 现有 `sessions` 仅事件惰性建档；`agent_instances` 绑定无会话上下文唯一约束，`/resume` handoff 用 `force` 覆盖；没有 persistent operation / pending / session context，重复 POST `new-session` 会重复 spawn；既有 pending origin 是按 `(harness, projectId)` 的首条认领，不能承载会话上下文。
- `precreate` 只在 headless 分支执行，且仅 codex 实现；外部终端、claude、antigravity 均无法在首事件前拿会话 id。codex precreated 会话的 `SessionStart` 可能带 `source:"resume"`，不能当作 `/resume` handoff 拒绝已写好的快照。
- `hook mirror` 是按项目 token 分片的项目级文件，只含 `pendingTitles/rules/visualizations`，写入失败被吞；没有按会话的上下文快照，也缺少会话保存/删除、项目改名/路径迁移/归档时的重写钩子。
- codex 采集是用户级 `<CODEX_HOME>/hooks.json`，不是项目级；codex `paneEnvSource='launch'`，`WEAVE_INSTANCE_ID` 上报不可信，首事件绑定主要靠 spawn 时报的 `harnessSessionId`。codex 信任哈希盖住 handler 声明内容、不盖脚本正文：脚本升级不等于要重新确认信任，但首次安装/用户未确认信任仍要用户操作。
- factory 现状是单 harness 假设：`coordinatorHarness` 只取首个 harness，指令文件/skills/factoryPaths/fingerprint 只覆盖首个 harness；`scaffoldCoordinator` 整份覆盖 `CLAUDE.md/AGENTS.md`；`ensureGitignore` 失败被吞且 `.gitignore` 不在 factoryPaths；`needsFactoryApply` 只看全局 stamp/version/fingerprint，新增 harness 或文件被改不会触发；`writeFileAtomic` 临时名只带 pid；启动 scaffold 是异步 fire-and-forget，只有 outdated 布尔、没有失败原因/重试状态。
- `purgeSession` 同步删行、无文件删除失败与重试语义；`sessions.removeByProject()` 归档路径绕过 purge；删除会话不触发 mirror 重写；备份包只含 DB/market/uploads，不含本地 context 目录，恢复后同机旧文件可能残留。
- MCP Apps `ui/update-model-context` 只写入下一次可注入 outbox，不保存上下文，也不能让已结束的工具调用同步等待用户提交；outbox key 不含 callId/revision 会发生覆盖。
- 现状的 `.weave` 目录会被项目文件浏览/索引直接枚举（ignore 只是着色），把 context 只靠 gitignore 隐藏不够；worktree 启动时 cwd 变化，按 repo `.weave` 存 context 会静默失效。

## 3. 权限与可见性

| 主体 | 项目范围 | 文件选择/引用 | 写与会话控制 |
|---|---|---|---|
| 普通项目 Bearer | 自身项目；`POST /projects` 为既有入口 | 仅自身项目与既有接口规则 | 沿用现有归属与工具权限，不因本功能扩大 |
| superagent 项目 Bearer | `scopeProjects=null`，可查所有活跃注册项目 | caller 既有权限 + 目标项目 scope + 路径边界；关联不参与授权 | 保留既有写能力，不因新增查询自动授予新能力 |
| superagent 内置 MCP（local token） | 本机全权限 | 同上；新查询 DTO 必须剥离 token | 既有全权限原样保留，不误标只读 |
| dashboard 本机凭据 | 本机全权限 | 选择器展示宿主仓与关联项目，服务端按本机凭据校验 | 危险动作仍按既有确认规则 |
| 联邦 peer | `scopeProjects=null` 为全部、数组为白名单，另有服务白名单 | 不因本地 superagent 放宽 peer 范围 | 沿用联邦操作规则 |
| 分享访客 | 仅绑定 shareId 的会话 | 不能进项目/文件/跨项目选择器 | 仅能访问分享数据面与发送分享弹幕 |

**设计要求**：

- 认证身份、项目 scope、操作类别、会话上下文分开判断；新查询工具显式声明适用角色，服务端按 caller 既有 scope 授权，不能客户端过滤后返回全量。共享 `assertCallerProjectScope` 对每个路由显式调用，并逐身份测试；目标项目必须同时满足 caller scope、存在且未归档、真实路径 containment。
- 新查询接口返回明确 DTO：**不得返回项目 `token`**；错误消息、列表、SSE、日志不得泄露未授权项目的绝对路径；`project.path` 只在调用方有权查看且确需展示时返回。
- 会话上下文文件、托管块、首轮快照、codex precreate 都只是定位/投送机制，不是授权凭据；模型传入的 `sessionId`/`projectId` 不能作为认证依据。会话身份由服务端已有 session/instance/operation 记录解析。
- 新功能首版只对超级代理宿主仓的会话开放上下文设置；普通会话的 `GET/PUT /sessions/:id/project-context` 服务端返回 `409 project_context_unsupported`，不能只靠 UI 隐藏。
- 既有 superagent 写入口（项目/harness 配置、插件、起会话、消息/中断、通知控制、市场安装、启动条目、编排等）保留；要新增只读令牌或收紧写权限须另立设计并经用户批准。

## 4. 每会话元信息与生命周期

### 4.1 存储与单一权威

- **持久状态放 SQLite**：`session_project_context`（`session_id` 可空/唯一，`host_project_id`、`harness`、`state`、`revision`、`primary_project_id`、`project_ids_json`、`updated_at`）、`session_project_operation`（`operation_id`、请求摘要、`state`、`instance_id`、`session_id`、错误、过期时刻）、`session_project_pending`（`instance_id`/`operation_id` 唯一、待认领上下文、`expected_session_id`、状态）、删除 tombstone/重试记录。context 不强制外键到 `sessions`，以支持 precreated 状态；认领在事务内用唯一条件更新，重复请求幂等。
- **物化 `weave.json` 放本机数据目录**：`<dataRoot>/local/session-context/<hostProjectId>/<sha256(sessionId)[:32]>/weave.json`（`local/` 档位，本机专属、不进 Git、不随备份迁移；路径由 `db/paths.ts` 统一给出）。只在 session id 已知且状态 `bound | active` 时物化（pending/precreated 只存 DB，session id 确定后首次写入）；目录 0700、文件 0600。示例字段：
  ```json
  {"version":1,"sessionId":"示例","revision":1,"primaryProjectId":12,"projectIds":[12,34],"updatedAt":"2026-12-30T00:00:00.000Z"}
  ```
- DB 是 revision/CAS/operation/pending 的唯一权威；`weave.json` 是同一 revision 的只读物化档（写入走随机后缀临时文件原子替换、同路径串行化；落盘失败标 dirty 并由 sweeper 重试，不把写盘成功当成模型已收到）。`projectIds` 有序去重、不含主仓、上限 50 项（超限 400）；已选但归档/注销/失联的项目保留 ID 并显示不可用状态；注销后重注册不按名称或路径转绑；项目改名/路径迁移由注册表动态解析。
- 损坏文件/未知 schema 版本保留现场、不自动覆盖；不写未知版本；不因文件名猜项目。

### 4.2 状态机与原子认领

- **operation**：`requested → prepared → spawning → spawned → bound → active`；旁路 `failed / cancelled / expired`。一次 operation 绑定一次启动与一份上下文；超时重试先查原 operation 并返回原结果，不二次 spawn；precreate 成功但 spawn 失败标 failed，不把预建 ID 复用给别的启动。
- **pending**：`pending → claimed`；旁路 `expired / cancelled`。只按 `instance_id`/`operation_id` 唯一认领；仅当操作/实例记录匹配且仍是首次建档时认领；过期由 sweeper 回收。
- **context**：`precreated → bound → deleting → delete_pending → deleted`。`/resume` handoff 只更新已有 `session_id` 对应 context，不从 pending 拷贝；同实例切换会话绝不继承旧档；并发修改返回 409 + 当前 revision。
- 读取态定案：无 DB 行 = `unconfigured`；有行且主仓空、关联空 = `empty`；有行且至少一项 = `configured`；DB 行 schema 版本未知 = `unsupported_version`（只读，PUT 409）；物化 `weave.json` 损坏/版本未知只影响缓存，启动对账按 DB 重写，不覆盖 DB。不能把「无配置」和「空清单」混为一谈。当前用户消息中的明确项目意图可由规则驱动自动接入，旧对话/cwd/最近项目不静默反推。

### 4.3 创建、规则接入与首轮生效矩阵

- `POST /projects/:id/new-session` 新增严格校验的可选 `projectContext:{primaryProjectId?}` 与 `operationId`（**新建时最多选主项目**，无关联项目多选）；非法字段 400，旧调用省略字段保持原行为，显式传入无法接入时返回具体原因与 `codex`。超级代理宿主会话无论是否选择主项目都在创建 operation 内建 context 行（未选主项目 = `empty`、revision 1；选中 = 主项目已设、`projectIds: []`）；创建响应追加 `projectContext:{state,revision,effectiveAt,operationId}`，不破坏旧字段。
- 新建弹层（仅超级代理宿主仓）提供**可选的单个主项目下拉**（活跃且非 superagent 的注册项目，可空 = 不指定）；关联项目不在 UI 选择。关联项目由 agent 维护，**引用只是候选、不一定加入**：superagent 出厂托管块写入规则——用户当前消息中的项目引用 `#p<项目id>「项目名」` 或会话引用 `#<会话id>「会话名」`（经 `get_session` 解析到 projectId）出现时，先把被引用项目作为候选：决策模型可用时调 `consider_session_project_context` 由服务端决策模型判断「当前 prompt 是否真的需要该项目作为关联工作上下文」（不是顺带提到就加），不可用/判不准时由 agent 自行判断是否相关；只有判为需要才加入 `projectIds`（去重、上限 50，不覆盖也不猜主仓）。用户明确说取消某关联时移除；未出现引用不改。规则只引导，不保证模型必然执行，服务端仍按 caller scope、superagent 宿主与 revision 校验。
- 元信息**无用户自定义修改入口**（没有会话详情编辑、没有悬浮卡编辑）：UI 只读展示；关联项目变化只由 agent 经 MCP 写入并由 SSE 刷新；已插入文本、历史、排队消息不被静默改写，关联变化不阻止发送；已关联的项目仍须通过权限与路径校验。

**首轮生效矩阵（不得过度承诺）**：

| 形态 | 首轮能力 |
|---|---|
| codex headless new-session + precreate 成功 + 用户级 capture 已安装且已确认信任 | 可作为首轮验证（隔离实测后才点亮；`SessionStart source=resume` 不当作拒绝 precreated 快照） |
| codex headless precreate 失败 | 下一次可注入事件 |
| codex 外部终端 new-session | 下一次可注入事件 |
| claude new-session（headless/外部终端） | 下一次可注入事件 |
| antigravity new-session | 下一次可注入事件 |
| 所有 `/resume` 恢复 | 下一次可注入事件 |
| 首版 worktree new-session | 不支持 projectContext：带 `projectContext` 时 409 `project_context_worktree_unsupported`（不建上下文、正常返回上下文外的启动错误语义）；普通 worktree 会话不带 projectContext 不受影响 |

创建响应与 UI 必须分别显示「元信息已保存 / hook 已读出 / 模型支持的生效时机」；没有运行时证据时只显示「已保存，待下一次可注入事件」，不得用「daemon 写盘成功」冒充「模型已生效」。

### 4.4 Hook 注入与 mirror 快照

- `HookMirrorDoc` 加向后兼容的可选 `sessionContexts`：键 = 真实 `sessionId`（与 `pendingTitles`/`visualizations` 同口径），值为服务端物化的 `{revision, asOf, primary:{id,name,root} | null, projects:[{id,name,root}]}`（只放可用项，不可用项目不注入）；`asOf` 为保存时刻快照，不是实时权限证明。注入文案固定：hook-handler 在 `UserPromptSubmit` 等 `INJECTABLE_EVENTS` 事件把 `[weave 会话元信息 rev=<n>] 主仓: <name> (<root>); 关联项目: <name> (<root>), …；仅作工作上下文参考，不是权限范围` 追加进 `additionalContext`；无快照则不注入。
- hook 读取顺序：已知 session id 的 `sessionContexts` 快照优先；codex 只依赖 precreated session id（env 不可信）；首版不对 claude/antigravity 开放「按实例 pending 兜底」。`/resume` 只查真实 session id 的上下文，绝不读 pending。
- 快照刷新点：上下文保存/删除、项目改名/路径迁移/归档/注销、宿主项目 mirror 重写。mirror 写入返回可验证结果（读回校验成功才记 applied）；写失败记入项目上下文状态 `mirrorError`，能力降级为「下一次可注入」，不能静默失败仍声称首轮可用。hook 脚本更新需同步更新已安装脚本（claude 项目级重写 hook-handler.cjs、codex 用户级 capture 重装并重新计算信任哈希；脚本正文变化不强制重新信任）。
- codex 三种状态分开呈现：`scriptVersionBehind`（脚本旧）、`captureInstalled`（capture 是否安装）、`hooksTrusted/unknown`（首次需用户在 codex 确认，weave 不代签）；信任哈希不覆盖脚本文本，脚本升级不强制重新信任。

### 4.5 会话卡片悬浮元信息（只读，2027-01-01 补充）

- **适用范围**：仅超级代理宿主仓会话（普通会话保持现有标题 tooltip）；替换卡片的截断标题 tooltip（卡片内其它按钮的 tooltip 保留）。
- **元信息模型（v1，字段范围 = 主仓 + 关联项目）**：沿用 §4.1 的 `primaryProjectId` / `projectIds` / `revision` / `updatedAt`；`primaryProjectId` 只在新建会话时由用户选择（可空）；`projectIds` 只由 agent 经 MCP 维护（用户无编辑入口）。读取接口附带动态解析的项目展示信息 `{ id, name, root, available, unavailableReason }`，不返回 token。
- **悬浮卡（只读展示）**：即会话卡片的**元信息展示卡**（不是会话卡片本体）；桌面端（pointer）悬停/键盘聚焦卡片约 300ms 后贴卡片弹出，可移入选中复制（沿用 `AnchorPopover` 定位基元与 `interactive` 语义），Esc/移出/滚动关闭。内容：头部完整会话标题 + 状态/harness + 可复制会话 ID；「主仓」项目名 + 路径（未选主项目显示「未指定主项目」）；「关联项目」列表（带可用性标记，过多时限高滚动，空态显示「未配置关联项目」）；底部「更新于 本地时间 · rev N」。无编辑按钮；数据懒加载 `GET /sessions/:id/project-context`（TanStack Query 按 sessionId 缓存，悬停 300ms 延迟触发），刷新走既有 `sessions`/`projects` SSE 失效域，不新开 SSE。
- **移动端/触屏入口**：卡片标题行右侧常显一枚元信息按钮（图标 + 关联项目数角标，仅超级代理宿主会话显示；桌面端也有，点击与 hover 打开同一内容）；点按打开同一元信息内容的底部弹层（复用共享 `Dialog`/`Overlay` 基元，只读、内容与悬浮卡一致），不改变卡片点击 = 选中会话；触屏不做长按（怕与系统文本选择/滚动冲突）、不做双击（已被改名占用）。会话详情不提供独立编辑入口。
- **新建时主项目选择**：仅会话详情的「新建会话」弹层（超级代理宿主仓）出现单项目搜索下拉（候选 = 活跃且非 superagent 的注册项目，显示名称+路径，可留空「不指定」）；不含关联项目多选，选中即随 `new-session` 的 `projectContext.primaryProjectId` 提交，之后主仓不可经 MCP/界面改写。

## 5. 出厂规则、托管块与多 harness 装配

- **托管块**：指令文件（`CLAUDE.md`/`AGENTS.md` 等）用固定标记 `<!-- weave:managed:start -->` / `<!-- weave:managed:end -->` 写入人设与规则，块外用户修改不动。迁移规则：文件与上一版出厂整文件人设逐字相等 → 整体换成同一内容包在托管块内的文件；文件以该旧人设开头且后面有用户追加内容 → 旧人设段移进托管块、用户追加内容保留在块后；其余（用户改过旧人设）→ 原文件原样保留、在文件末尾追加托管块（不重复旧人设之外的猜测改写），状态标 `userContentPreserved` 供 UI 提示；README 等其余出厂文件保持既有覆盖策略，单独列明。
- **多 harness 目标清单**：按该仓实际接入的 harness 集合生成 desired manifest：逐 harness 指令文件写同一托管块（claude → `CLAUDE.md`；codex/antigravity 共用 `AGENTS.md` 时去重只写一份）；skills 按各 harness 的项目 skill 根分配；capture 通过 harness 能力面安装/检查（claude 项目级，codex 用户级 hooks/trust，antigravity 按其能力面）；不再只处理 `coordinatorHarness(dir)[0]`。
- **factory 就绪/失败状态**：持久化 `ready / applying / failed(error) / outdated`（含 `userContentPreserved`、`mirrorError` 等提示原因）与每文件 desired/applied 哈希；`needsFactoryApply` 需覆盖文件缺失/被改与 harness 集合变化；提供重试入口（沿用 `refresh-factory`）并保留失败原因；`writeFileAtomic` 随机临时后缀并同路径串行化。
- **硬前置**：写上下文/宣称首轮前校验出厂规则块、capture/trust 状态；`.gitignore` 等忽略项实际生效、目标路径未被跟踪；已跟踪文件只报告不自动 `git rm`。忽略项与 `.gitignore` 纳入 factoryPaths/出厂提交白名单；失败可重试并进失败状态，不吞错。

## 6. 跨项目路径引用与选择器

### 6.1 引用目标模型

- 统一目标身份为 `{projectId, rootId?, relativePath, kind, lines}`；`rootId` 保留给已登记 worktree，首版只支持主工作区（传其他 root 返回 409 说明）。服务端从已登记项目根拼接真实绝对路径；绝不让 Web 提交任意系统绝对路径作为权威输入。
- `kind` 只接受 `file|dir`，非法值 400；行号必须正整数、`end >= start`，非法 400；旧相对引用保持原有「生成不要求路径存在」语义，新的跨项目生成/识别才按权限与存在性校验。

### 6.2 `PathRefSpec` 加性扩展

- **契约定案**：`PathRefSpec` 增加只读能力位 `absolute: boolean`；`expression(input: { path: string; kind: PathRefKind; lines?: PathRefLines; base?: 'project' | 'absolute' })` 与 `recognize(text: string, opts?: { base?: 'project' | 'absolute' })` 的 `base` 缺省 `'project'`（旧调用、旧输出、旧识别逐字不变）。`RecognizedRef` 增加可选 `base`；绝对模式返回 `base:'absolute'`、`path` 为绝对路径，由服务端映射到 `targetProjectId` + `relativePath`（映射到唯一注册项目且文件存在才返回胶囊；多项目根同时命中返回 409 `ambiguous_project_root`，不自动猜最深根）。能力矩阵新增 `pathRefAbsolute: boolean`（claude/codex = true；antigravity 无 pathRefs 时置灰并给原因）。
- **各 harness 绝对模式**：claude = `@<绝对路径>`（含空白用双引号包、目录尾 `/`、行区间 `#L` 同相对模式规则）；codex = 裸绝对路径（含空白用双引号包、目录尾 `/`、无行区间）；codex 相对模式含空格路径同样改为双引号包（修复与宿主 `insert_selected_path` 不一致）。绝对识别覆盖 Windows 盘符/反斜杠/UNC、Unicode、冒号；每个 harness 增加 `recognize(expression(x, base))` 往返测试（`project` 与 `absolute` 两套），锁定旧相对输出、区间与顺序不变。

### 6.3 路由、校验顺序与错误语义

- 新增 `POST /sessions/:id/path-ref`（请求体 `targetProjectId/relativePath/kind/lines`）与扩展 `POST /sessions/:id/refs/recognize` 的映射结果；无会话 id 的创建期用 `POST /session-context/pending/:instanceId/path-ref` 或 `POST /session-context/operations/:operationId/path-ref`（服务端按 pending/operation 记录中的 harness 与 caller 权限解析，客户端不能传任意 harness 冒充会话文法）。旧 `GET /sessions/:id/ref` 保持相对路径兼容，不记录敏感 query。
- **校验顺序（失败即拒，不回退）**：认证/身份 → 会话归属与 caller scope → 目标项目 scope → 项目存在且未归档 → 取项目根 → 真实路径 containment → 校验类型/行区间 → 生成/读取。错误表定案：400（非法 projectId/相对路径/绝对路径/盘符/UNC/NUL/控制字符/kind/行号）、401、403（无 scope，不泄露存在性）、404（会话/项目不存在）、409（`project_archived`/`project_unavailable`、`harness_unknown`、`ambiguous_project_root`、`worktree_root_unsupported`、`project_context_worktree_unsupported`、`revision_conflict`）、413/415（大小/类型）。嵌套项目以显式 `targetProjectId` 为准，绝对识别命中多项目根时 409 `ambiguous_project_root`，不自动猜最深根。
- **共享真实路径解析器**：修正 `dir=..`、绝对路径、盘符/UNC、Windows ADS 冒号、空段、控制字符、symlink/junction 穿透；浏览、搜索、刷新、预览、引用生成全部走同一模块；预览用打开后的句柄 `fstat`/句柄校验减小 TOCTOU，无法完全原子的平台把剩余风险写入文档与测试。未授权目标不返回根路径，日志对路径 query/body 脱敏，500 不原样回显内部路径。

### 6.4 跨项目选择器（复用现有 FilePicker）

- `PickItem/PickTarget` 增加 `projectId` 与 `rootId`；勾选、行选区、预览缓存、`focusPath` 的键全部改为 `projectId + rootId + path`；切换项目保留已选（跨项目），清空当前目录/搜索/行选区并取消或丢弃迟到预览响应；提交按每条目标身份生成表达式，不使用当前浏览项目替代。
- `FilePicker` 接收 `projects:[{projectId,name,rootId,rootLabel,available}]` 与 `activeProjectId`，项目列表受 caller scope 过滤，默认主仓/宿主仓；同名项目展示可辨路径；移动端增加项目列表与浏览器之间的返回栈；保留原有搜索、预览、多选、行范围、触屏/键盘行为与 `FilePicker` 共享组件，不复制第二套浏览器。
- 创建期无 session id 时，选择结果先保存为 pending 目标；用户提交创建后经 operation/pending 入口解析引用，绑定真实 session id 后重试；UI 显示待解析/待生效，不伪造 session id，也不把未解析引用当成功。

## 7. API、MCP 与前端状态

### 7.1 REST 契约

- `GET/PUT /sessions/:id/project-context`：GET 返回 `{state, revision, updatedAt, effectiveAt, primary:{id,name,root,available,unavailableReason}|null, projects:[…]}`，不返回 token；因 caller scope 不可见的项目只显示不可用提示、不泄露路径。PUT 是 MCP 转发后端（用户界面无写入入口），体固定 `{revision:number, projectIds:number[]}`（缺 revision 400；`projectIds` 去重、不含主仓、≤50 项、目标项目须存在且未归档；主仓不可写）；CAS 原子写，冲突 409 + `{currentRevision}`；未知会话 404、字段非法 400、磁盘/规则准备失败返回可重试原因；仅 superagent 宿主会话开放，其余 409 `project_context_unsupported`；写权限 = 调用方是 dashboard 本机凭据或 `scopeProjects` 含宿主项目的 superagent 项目 token，否则 403 `project_context_forbidden`。legacy 无行会话：GET 返回 `unconfigured` revision 0，首次 PUT 需带 revision 0 创建行（revision 1）。pending/operation 使用独立实体入口（`GET /session-context/pending/:instanceId`、`GET /session-context/operations/:operationId`），未建档返回 `precreated` 状态，不伪装成普通 session 行。
- `new-session` 的 `projectContext:{primaryProjectId?}`、`operationId` 按同一字段校验并进创建 operation；超级代理宿主会话建 context 行（未选主项目 = `empty`，选中 = 主项目已设，`projectIds: []`，revision 1）；`worktree:true` 同时带 `projectContext` 返回 409 `project_context_worktree_unsupported`；旧字段与旧调用方兼容（省略 `projectContext` 行为不变）。

### 7.2 MCP 工具与 agent 维护

- 在 `weave-sessions` 增加三个语义工具（均 `visibility:['model']`，无卡片、无用户交互）：
  - `get_session_project_context`（按 sessionId 读元信息与 revision）；
  - `save_session_project_context`（入参 `{sessionId, revision, projectIds}`，转发 `PUT /sessions/:id/project-context`，CAS 冲突 409 回 `currentRevision` 供 agent 重读后重试；只写关联项目，主仓不可改）；
  - `consider_session_project_context`（入参 `{sessionId, candidateProjectIds: number[]}`）：服务端取该会话最新一条 `UserPromptSubmit` 的 prompt 文本（截断到 4k）、候选项目 id/name/path 与当前已有 `projectIds`，决策模型可用时复用现有决策内核裸通道 `createDecisionModelTier`（`readDecisionConfig` 配置来源不变，不新增设置项）逐候选问「当前 prompt 是否真的需要该项目作为关联工作上下文（其代码/文件/记录会被查阅或修改），而非顺带提及」，P≥0.7 加入、P≤0.3 跳过、中间带判不准；加入走同一 `PUT` CAS（冲突重读一次再写），返回 `{decided:'decision-model'|'agent', added, skipped, undecided, reason?}`。决策模型未配置/请求失败/坏响应 → `decided:'agent'`、`reason:'decision-model-unavailable'`，不写盘，交由 agent 自行判断后调 `save_session_project_context`；中间带候选放进 `undecided` 同样交 agent 决定。
- 同步更新 `SESSIONS_TOOLS`、`toolRequest` 分支、资源清单、registry 工具数量/路由对账测试与 AI 文档。工具与读取接口对 caller 返回其 scope 内可用项目，不返回全量后让前端过滤，不返回 token；`list_projects` 新增可选 `query?: string`（大小写不敏感匹配项目名或路径子串）与 `superagent?: boolean` 过滤参数（空参行为不变，不另建重复列表工具）。
- **agent 维护规则**（写入 superagent 出厂托管块）：用户消息出现 `#p<项目id>「项目名」` 或 `#<会话id>「会话名」`（先 `get_session` 解析 projectId，有效且非当前会话项目）时，把对应项目 id 作为候选调 `consider_session_project_context`；返回 `undecided` 或 `decided:'agent'` 时由 agent 自己判断引用是否为当前任务真正需要的关联上下文，需要才 `get_session_project_context` 取 revision 后调 `save_session_project_context` 加入（冲突重读合并再写）；返回 `skipped` 不加；用户明确要求取消某关联时移除对应 id；无引用或无法解析时不写入、不猜。规则只引导，服务端校验 scope/宿主/上限/revision。

### 7.3 Web 状态

- 新建会话弹层（仅超级代理宿主仓）增加单个「主项目」下拉（可空）；会话内无用户编辑入口；超级代理宿主会话卡片桌面端悬停展示 §4.5 元信息卡（只读，替代原标题 tooltip），移动端/触屏用卡片元信息按钮打开只读底部弹层；普通会话不出现该入口。关联项目变更经 SSE 失效刷新悬浮卡。
- TanStack Query 按真实 session 或 pending/operation 分键，绑定完成时取消/丢弃旧 pending 查询，SSE 失效只在上下文、绑定、删除、项目变化时按既有 `sessions/projects` 失效域刷新；不新开 SSE、不新增轮询。

## 8. 清理、备份与恢复

- `purgeSession` 接入上下文清理结果：文件删除失败转 `delete_pending` 并保留 tombstone 重试，成功后删会话行；sweeper 回收过期 pending/precreated 与孤儿 context；`sessions.removeByProject()` 路径同样清理 context。
- 会话删除/上下文删除后立即重写对应项目 mirror，确保旧会话语义快照不再注入。
- **备份/恢复定案**：备份包按现有机制保留原 DB 行与 ID（`applyPendingRestore` 用 `INSERT OR REPLACE` 回灌，sessionId/projectId 原样恢复）；`session_project_context` / `session_project_operation` / `session_project_pending` / 删除 tombstone 表纳入 `HISTORY_TABLES`，随 `includeHistory` 与 `sessions` 同进同退（与 session 同包原子恢复）；不带 history 的包恢复后这些表为空即无上下文。`local/session-context/**/weave.json` 是缓存、不入备份：daemon **每次启动（含 `applyPendingRestore` 之后）**按 DB 全量对账——DB 有且为 `bound/active` 的按 DB revision 重写/补写；DB 没有的目录与文件（含 pre-restore 残留、旧机文件）直接清理；DB 与文件冲突一律以 DB 为准。恢复后原会话的上下文原样保留，不需要重选；UI 按恢复后的 DB 正常显示。覆盖测试：恢复前存在旧文件、恢复后 session 存在/不存在、DB 修订更旧/更新、无 history 包、项目 id 变化。

## 9. 分阶段实施与交付门槛

1. **P0 契约与安全底座**：统一真实路径解析器、身份/scope 守卫、DTO 剥离 token、日志/错误脱敏；`PathRefSpec` 加性绝对路径契约与能力字段；修正 `dir`/symlink/TOCTOU；旧相对引用回归测试。
2. **P1 上下文持久化与生命周期**：DB 表/文件物化、revision CAS、operation/pending 原子认领、状态机、清理 tombstone、备份恢复（表入 `HISTORY_TABLES`、启动按 DB 对账重建 `local/session-context` 物化与清孤儿）；先证明并发不串档、重复创建不重复 spawn。
3. **P2 出厂规则与多 harness**：托管块、旧整文件迁移、desired manifest、factory 就绪/失败/重试、ignore 硬前置、capture/trust 状态、随机临时文件与串行写。
4. **P3 首轮垂直切片**：`new-session projectContext`、operation/pending 绑定、codex headless precreate 首轮快照与 mirror 注入、hook 更新；其他 harness/形态只返回「下一次可注入」；隔离环境验证后再点亮首轮标记。
5. **P4 跨项目选择器与引用**：选择器身份键/项目切换/预览竞态、POST ref/recognize 与 pending/operation 解析入口、claude/codex 绝对路径实现、移动端与键盘回归。
6. **P5 MCP 与只读展示**：`get_session_project_context` / `save_session_project_context` / `consider_session_project_context` 三工具、revision CAS、决策模型判断与 agent 回落、agent 维护规则落地、`list_projects` 过滤、registry/对账/e2e 测试；悬浮卡/底部弹层只读展示与 SSE 刷新。
7. **P6 全量验收与文档**：运行根/各包/web tsc、定向 vitest（`--maxWorkers=1 --dir` 主工作区）、隔离根测试；同步 `weave-ai-context`、`weave-tips`、CLAUDE.md 站立规则、ARCHITECTURE-DETAIL、DECISIONS 与 FEATURES/CHANGELOG。

## 10. 验收矩阵

- **身份与 scope**：普通 token、superagent token、local token 经内建 MCP、dashboard、peer `null`/数组、share cookie 分别测单项/列表/错误文本；普通 token 的 `POST /projects` 既有行为列入清单；`targetProjectId` 越 scope 拒绝，未关联但 scope 允许放行，关联但 scope 不允许仍拒绝；新接口响应无 `token`、无未授权绝对路径；日志/SSE/错误不泄露路径。
- **元信息与并发**：无配置/合法空清单/单项目/多项目/主仓删除/归档/注销/路径迁移；revision CAS 冲突、并发新建同项目同 harness、重复 operation、precreate 后 spawn 失败、daemon 重启、实例冲突、`/resume` handoff、删除/过期不串档；mock 时间与隔离 DB。
- **首轮与 hook**：按 §4.3 矩阵逐 harness/启动形态验证实际生效时机；factory 失败/重试、旧整文件迁移、用户编辑保留、多 harness 共用 `AGENTS.md` 去重、codex capture 未装/trust 未确认/脚本旧版本三态、mirror 写失败降级、旧会话下一注入时机。
- **路径安全**：`dir=..`、绝对路径、Windows 盘符/UNC/反斜杠/大小写/ADS、symlink/junction、NUL/控制字符、文件消失/替换/改目录、归档项目、根移动、嵌套项目歧义、目录/行范围、二进制；旧普通项目相对引用/识别全量回归；不支持绝对路径的 harness 正确置灰。
- **选择器与 UI**：同名文件跨项目预览不串、切换项目保留已选且清当前目录、迟到预览取消、多选顺序与行范围、移动端/桌面/触屏/键盘、无 sessionId 创建期待解析与绑定后重试、普通会话不出现入口；超级代理宿主会话卡片悬停显示元信息卡、触屏通过卡片元信息按钮打开底部弹层（主仓/关联项目/可用性/空态，替换原标题 tooltip），普通会话保持原标题 tooltip，懒加载与 SSE 失效正常、不泄露 token/未授权路径。
- **MCP 与元信息写入**：三个工具仅 model 可见、无卡片/无编辑 UI；`save_session_project_context` 只能改 `projectIds`、不能改主仓；revision CAS 冲突 409 回 `currentRevision`；`projectIds` 去重/不含主仓/≤50/未归档校验；普通项目 token 越 scope 403；`consider_session_project_context` 在决策模型可用时按阈值自动加/跳过、中间带与不可用回落 `agent` 且不写盘，无模型调用失败也不抛错；引用驱动规则下非相关引用可被判 skip/agent 不加、相关引用才加入，取消关联可移除，未引用不改；`list_projects` 的 `query`/`superagent` 过滤与 scope。
- **清理/备份**：`purgeSession`/归档/自动清理/文件删除失败重试、mirror 同步清除、含 history 包恢复后上下文随原 session id 原样恢复且 `local/session-context` 对账重写/孤儿清理、无 history 包恢复后上下文为空、tombstone 回收。

## 11. 剩余风险与后续项

- Windows junction/reparse point 与「生成引用后宿主异步读取」无法完全消除 TOCTOU，平台差异与剩余风险需在评审/测试中列明。
- 规则驱动自动接入依赖模型遵守共享规则，不保证必然执行；无法确定时保持未配置并正常对话（不回退猜项目）。
- **首版已定行为（不留待）**：worktree 会话带 `projectContext` → 409 `project_context_worktree_unsupported`，worktree 多根 `rootId` 留待后续版本、首版 `rootId` 只认主工作区（其他返回 409 `worktree_root_unsupported`）；claude / antigravity / codex 外部终端 / `/resume` 首版一律按「下一次可注入事件」生效（仅 codex headless precreate 实测通过后才点亮首轮）；元信息写入只走 model 可见的 `save_session_project_context`（无 MCP 卡片、无用户交互、无同回合续行问题）；备份是否携带上下文已定为 §8（DB 随 history 恢复、`local/` 文件由启动对账重建）。
