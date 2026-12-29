# WAI 代码探索引导与查询缺口修复计划

> 状态：**待批阅，未经批准不实施**。起草：2026-12-28；评审修订：2026-12-28（3 个只读子 Agent 评审）。本文是建议方案，不是已生效的架构裁决；批准后仍待明确实施指令。
> 关联背景：[wai-codegraph-replacement.md](wai-codegraph-replacement.md)（M6 代码探索与 CodeGraph 替代）。工作区并行会话的未提交改动不纳入本计划范围。

## 1. 问题与实测事实

Architecture MCP（`weave-architecture`）的既定定位包含**代码探索**：已知符号的定义/源码、callers/callees、调用路径、影响面与变更前上下文；WAI 替换计划明确将 `architecture_explore`、`architecture_find_symbol`、`architecture_change_context`、`architecture_analyze_impact` 作为 CodeGraph 的探索替代面（`docs/plan/wai-codegraph-replacement.md:51,94-95`）。

2026-12-28 只读实测（daemon 运行且 MCP 可调用时）：

| 检查 | 结果 |
| --- | --- |
| `architecture_find_symbol("verifySessionTarget")` | 命中 `packages/weave-server/src/daemon/session-target.ts:44` |
| `architecture_explore("verifySessionTarget")` | 返回源码切片、调用方、被调用方、callPaths、blastRadius；源码与 Read 对照一致 |
| `architecture_find_symbol("architecture_explore")` | 返回空——它是 `ARCHITECTURE_TOOLS` 数组中的字符串值，不是可索引的代码符号 |
| `architecture_explore` 长英文自然语言 query | 返回 `transcript-store`/`weave-harness` 等无关符号，目标 `daemon/mcp/architecture.ts` 未命中，且 `budget-truncated` |
| `architecture_explore` 中文自然语言 query | 句中只保留 ASCII `MCP`，抽到测试文件里的 `mcp` 变量；中文词全部丢失（纯中文且无 ASCII 时走整串 `LIKE '%整句%'`，基本不可能命中） |
| `architecture_index_status` | 可调用；报告 `state: partial`、`degradedReasons: ["binary-skipped"]`；期间观察到 `freshness.state: indexing` 及快照变更 |

同时核对了当前仓库状态：

- `.mcp.json` 已配置 `weave-architecture`，`.claude/settings.json:218-219` 已启用，`.codex/config.toml` 也已配置；
- 但 `CLAUDE.md`、`CLAUDE.local.md`、`AGENTS.md` 均**没有** `<!-- weave-architecture:start -->` 指令块（全仓 grep 仅命中文档、dist、测试与索引缓存）；
- 该指令块只在 `weave-architecture` 项目档 MCP 安装/卸载时经 `market-install.ts:209-210,307-308,411-412` 写入或移除，没有升级/存量安装回填路径；`rpg/provisioning-files.ts:63-102` 的 `ensureBuiltinMcp` 也直接 `mcpWrite`，不写指令块。

**归结**：不是 Architecture MCP 不支持代码探索，而是「引导到达模型」「工具描述定位」「query 检索质量」「空结果/降级反馈」四个环节存在缺口。此前在适合结构化探索时没有优先使用它，首先是模型工具选择问题，但上述缺口放大了这个问题。

## 2. 缺口清单

| 编号 | 缺口 | 证据/影响 |
| --- | --- | --- |
| G1 | 存量项目缺少 WAI 指令块；写入仅覆盖安装路由，且读侧只看项目档 | 本仓库 `.mcp.json` 已装但无标记块；2026-12-27 决定（`docs/DECISIONS.md:19`）落地前安装的项目全部缺失；升级/手工配置不触发；`rpg/provisioning-files.ts:63-102` 跳过；`rpg/provisioning.ts:456-460` coordinator factory apply 会整文件覆盖指令文件导致块丢失 |
| G2 | 工具描述与 MCP 服务层没有明确「代码探索首选」「query 语义」「何时用 Grep」 | `daemon/mcp/architecture.ts:247-249,96-123,181-207`；MCP Server 未设置 `instructions`（`daemon/mcp/registry.ts:166-173`；SDK 1.32.1 已支持 `ServerOptions.instructions`） |
| G3 | `architecture_explore` query 只用 ASCII token、截前 8 个、无停用词；候选按 `file_path ASC LIMIT 80`；打分只认子串；LIKE 未转义 | `intelligence/explore.ts:67-69,97-115,159-194`；长问句丢掉关键 token、无关文件靠前、`callers` 跨段子串误命中 `callerScopeAls`、`get_user` 中 `_` 被当 LIKE 通配符、中文问题几乎无解；与 `wai-codegraph-replacement.md:51`「自然语言关键词」目标有差距 |
| G4 | 零命中/显式符号不存在/文件切片截断/显式占满名额后 query 被跳过都没有可操作 warning | `explore.ts:556-558` 仅在全部输入为空时加 warning；空结果与「索引里没有」不可区分；`maxSymbols=8`、`maxSliceLines=80` 默认值下大文件靠后符号看不到；显式 `symbols` 匹配是大小写敏感精确等值 `IN`，部分同名/大小写不同/带 `()` 会静默不命中；`files` 无数量上限 |
| G5 | 索引 `partial` / `degradedReasons` / `freshness.indexing` 缺少面向模型的简短可操作提示 | `architecture/queries/freshness.ts:240-274` 只对 watcher degraded 与引用文件 pending 加横幅，且 result 无 `freshness` 时（`service.ts:1248` 只在 stale 时挂）直接早退返回 JSON，因此 fresh + `degradedReasons` 横幅根本不会生效；实测索引重建期间快照与覆盖状态变化 |
| G6 | 缺少查询质量的回归样本 | 现有测试覆盖协议/预算/调用关系，未覆盖自然语言、CJK、噪声 token、空结果反馈 |

## 3. 目标与非目标

**目标**：

1. 项目已装 `weave-architecture`（任一 harness、任一等价安装档位）时，模型在下一会话稳定拿到清晰的使用指导；不依赖用户重拨开关；不误删已有块。
2. 工具描述与 MCP 初始化说明准确表达职责：结构化代码探索优先；字面量/配置/注释/未索引内容用 Grep；Read 核对源码。
3. `architecture_explore` 的 query 对短关键词、常见自然语言、中文、明确符号名都给出可靠排序；无命中时给出可操作反馈；保持 REST/MCP 契约兼容。
4. 用可重复测试锁定排序、分词、反馈、引导回填与 provisioning 行为。

**非目标**（本计划不做）：

- 给 Architecture MCP 加源码全文检索 / embedding 语义检索 / 自动 grep；
- 改变 `architecture_find_symbol` 的符号表定位，让其搜索字符串字面量或注释；
- 修改索引快照格式、Provider 协议或 CodeGraph CLI 回退；
- 取代 `architecture_change_context` / `architecture_analyze_impact` 的既有语义；
- 修改 MCP 鉴权/项目作用域/预算上限。

## 4. 设计

### 4.1 引导到达模型（Phase 1）

**4.1.1 单一文案来源（复用既有文件，不新建跨层模块）**

- 文案常量与 `ARCHITECTURE_INSTRUCTION_BLOCK`、marker、upsert/remove 统一留在 `packages/weave-server/src/install/architecture-instructions.ts`（导出纯文案，供 `daemon/mcp/architecture.ts` / `registry.ts` import）。
- 不新建反向依赖的 `daemon/architecture` 文案模块。
- 同步修复/统一共享写入逻辑：把「读各 harness 全部 MCP 档位 → 判定 present/absent/unknown → ensure/remove 指令块」抽成共享函数，供 `market-install.ts` 安装/卸载、`rpg/provisioning-files.ts` 自动物化、`rpg/provisioning.ts` factory apply/backfill **共用一处**，消除三份重复实现。

**4.1.2 安装判定与对账（防误删）**

- 判定按每个 harness 的 `surface.mcpScopes()` **全部适用档位**（claude：project/local/user；codex：project/user；antigravity：空跳过），不再只看 project 档。
- 三态判定 `present / absent / unknown`：读取或解析失败（`.mcp.json` 非法 JSON、`~/.claude.json` 损坏、`.codex/config.toml` 非法 TOML）一律 `unknown`，**不执行 remove**，只记 warning（且只记项目名/错误码，不打印配置内容/token）。
- 仅当所有 harness、所有适用档位都明确 `absent` 才调用 `removeArchitectureInstructions`；共享 `hasArchitectureMcpInstalled` 与卸载路由同一判据。
- 对账范围与路径校验：跳过空路径/非绝对路径/不存在目录；明确归档项目（`list()` 不含）不处理；`superagent`/隐藏项目是否纳入由用户裁决；`lstat`/`realpath` 校验，符号链接越出项目根默认跳过并记录；`removeArchitectureInstructions` 在「删后为空且是 symlink」分支改用 `unlink`/不覆盖链接目标，不得清空共享 dotfiles。
- 写入原子性：`ensureArchitectureInstructions`/`removeArchitectureInstructions` 改临时文件 + rename 原子替换；进程内与安装/卸载路由串行（单飞 promise/mutex），避免 `weave init`/daemon 对账并发覆盖导致丢块；`ensure` 幂等，二次运行不改 mtime。
- 自动写共享且在版本控制中的 `CLAUDE.md`/`AGENTS.md` 会产生未提交 diff：本计划默认沿用现有 `targetInstructionFile` 选择逻辑，但把「是否优先本机档（`CLAUDE.local.md`/`AGENTS.override.md`）而避免改跟踪文件」列为待裁决项（§7）。

**4.1.3 回填触发点**

- 存量项目一次性回填放 `daemon/startup-lifecycle.ts` 的 `UPGRADE_TASKS`（同一 task id 加入后版本指纹变化，对存量触发一次；任务内逐项目 `try/catch` 隔离，单项目失败记日志/待同步，不让全局 `bootReadiness` 长期 `degraded`；失败语义需与 `UPGRADE_TASKS` 版本戳重试机制兼容）。
- 日常同步由安装/卸载路由、`rpg/provisioning-files.ts` 自动物化、coordinator factory apply 后的同步负责；**不**在每个 daemon 启动做全项目遍历（如用户要求常驻对账，落 `runStartupLifecycle` 且逐项目隔离失败）。
- `rpg/provisioning.ts:456-460` coordinator factory apply 写 persona 时保留/拼接架构块（写后补同步）；角色仓只有 4 枚通用 MCP、无 `weave-architecture`，不写块；补 provisioning 与 factory re-apply 测试。
- 保留安装路由的同步逻辑；指令块写入失败（如只读）作为附属步骤记录日志/返回 warning 或 `instructionsWritten:false`，不把已落盘的 MCP 安装报成失败（避免重试 409 卡死）；写失败不得冒充成功。

**4.1.4 引导文案内容**

简短、可决策（示例要点）：

- 寻找符号/调用链/影响/变更上下文：优先 `architecture_find_symbol` → `architecture_explore`；改动前用 `architecture_change_context` / `architecture_analyze_impact`。
- `architecture_explore.query` 优先用短符号关键词或文件名，自然语言描述也可用；已知符号/文件时优先传 `symbols` / `files`；`maxSymbols`、`maxSliceLines` 可按需提高。**不要**写「不是完整问句」这类与 Phase 2 自然语言改进目标冲突的口径。
- `architecture_find_symbol` 只查符号名/限定名，不查字符串字面量、注释或文件内容；准确语义以 Phase 1 实测后描述为准。
- 查字面量、配置键、错误文案、注释、未索引/不支持语言文件：用 Grep / Glob。
- 修改前用 Read 核对源码；看 `warnings`、`unresolvedEdges`、`coverage.degradedReasons`、`budget.truncated`；覆盖/新鲜度用 `architecture_index_status`。
- 所有工具必须传 `projectId`（缺了报 `invalid-input`）；MCP 已连接直接调用，不必先执行 `weave arch status`；MCP 不可达（如 `ECONNREFUSED`）时回退 CLI `weave arch explore`/Grep/Read；CLI 需项目已注册、功能启用且索引缓存已存在（缺索引用 `weave arch index`）。
- 更新 `architecture-instructions.test.ts` 既有断言（当前断言含旧口径文案），并补 `coordinator-mcp-e2e.test.ts` 对齐。

**4.1.5 `weave init` / `weave uninstall` 交互**

- 核对 `mergeClaudeMd` 与 `writeInstructionFiles` 在 claude 共享/local、codex/antigravity 共享/override 且已有架构块时逐字节保留块外内容；补测试（实际测试目录 `packages/weave-cli/src/__tests__/claudemd-gen.test.ts` + 新增 `instruction-files.test.ts`）。
- `weave uninstall` 当前只剥离 `weave:start/end`，可能留下架构块：是否同步剥离（或交给 daemon 对账清理）列为裁决项并补测试。

### 4.2 工具描述与 MCP 服务 instructions（Phase 1）

- `McpServerDef` 增加可选 `instructions?: string`，`buildServer` 传入 MCP SDK Server options（SDK 1.32.1 已支持，仅 initialize 响应带出，无状态每请求新建）；仅 `weave-architecture` 设置，其余 7 个内置服务不出现 `instructions` 字段。
- 更新工具描述（保持一行、不堆长文）：
  - `architecture_explore`：代码探索首选入口；列出返回段；说明 `query` 是符号元数据词法匹配、短关键词优先、自然语言描述可用但覆盖/命中取决于索引；字面量/配置用文本搜索；预算/告警含义。
  - `architecture_find_symbol`：先实测 `>=3` ASCII 标识符、驼峰中段（`verifySession`/`SessionTarget`）、下划线、中文、带 `.`/`$` 在 FTS5 unicode61 下的真实返回（`query.ts:115-124`：≥3 且 `^[A-Za-z0-9_$.]+$` 走 FTS phrase，否则 LIKE），再据实写描述；不搜索源码内容或字符串字面量。
  - `architecture_index_status`：结果为空、需要确认覆盖/新鲜度时调用；`partial`/`degradedReasons` 的含义。
- 同步 `install/builtin-mcp.ts` 的 `weave-architecture` 描述，加入代码探索/调用关系定位（面向资源管理 UI，不代替工具描述）。
- **宿主验证**：
  - Claude Code 已有证据：`CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH`（默认 4096 字符）明确提及 MCP server instructions 发送给模型（`claude/settings-catalog.generated.ts:507`）；instructions 总长度 `< 4096`。
  - Codex 仓库内无消费 `initialize.result.instructions` 的证据，**需实测**（临时 HTTP MCP 返回唯一标记串，用假 `base_url` 抓模型请求或查 rollout）；未生效则仅靠工具描述 + `AGENTS.md` 块。
  - Antigravity 无 MCP 面（`antigravity/assets.ts:27-31` `mcpScopes: () => []`），不验 `instructions`，只验证 `AGENTS.md` 指令块到达（override 语义下注意 `AGENTS.override.md` 落点）。

### 4.3 `architecture_explore` query 检索（Phase 2）

保持对外契约不变：REST `POST /projects/:id/architecture/explore`、MCP `architecture_explore`、CLI `weave arch explore` 的入参/字段不变；只改 `intelligence/explore.ts` 内部分词、候选检索、打分与 warnings。现有 `architecture-m3.test.ts:515-540` 的低分过滤用例按新语义更新，不能为迁就旧断言留误命中。

**4.3.1 检索策略（推荐：快照内一次读取 + 纯 JS 打分）**

- 首选方案：一次只读本快照的符号最小列集合（`stable_symbol_key, file_path, name, qualified_name, kind, signature, start_line...`，命中后再按 key hydrate），在 JS 中做 Unicode 分词、CJK bigram、停用词、边界打分、稳定排序取 `maxSymbols`。
  - 理由：规避 `symbols_fts` 的 trigram 特例（`schema.ts:539-546`：`tokenize='trigram'`，只索引 `name/qualified_name/file_path`，不含 `signature`，`snapshot_id` 为 UNINDEXED）、LIKE 四列全表扫描与路径字母序偏置、多 token × 多列性能；20k–45k 符号量级约几 MB 内存、单次顺序扫描。
  - 性能门槛：用合成临时库（20k symbols / 90k edges，纯查询路径不含 `readSlices`，预热后）测耗时；不劣于旧实现 2 倍且绝对目标 <300ms（宽松阈值防 CI 抖动），不拿真实仓库快照当 CI fixture。
  - 如果后续实测表明超大仓内存/延迟不可接受，再退到 SQL 预过滤；本计划不依赖 FTS。若复用 FTS，须明确：仅安全 ASCII `>=3` 字符、转义引号、限定 `{name qualified_name}`、2 字符及含 `/`/`-`/Unicode 走 LIKE；不得把 FTS 当路径/签名检索。
- 备选方案（仅作对照）：SQL 批次 + 带 ESCAPE 的 LIKE + 候选上限，每 token 独立配额、按分数排序后截断；不采用 `file_path ASC LIMIT 80`。

**4.3.2 分词**

- 用 Unicode 感知切分（`/[\p{L}\p{N}_$./-]+/gu`），英文转小写；对每个 token 裁掉首尾 `.`、`/`、`-`、`$`（避免 `verifySessionTarget.` 不命中）。
- 英文固定停用词集合过滤；保留整串 query 的精确/前缀匹配路径；token 长度：≥2 保留，1 字符 token 仅在整串精确匹配时保留；过滤后按 `(length desc, firstIndex asc)` 稳定去重截断到 16 个。
- CJK：按 Unicode 字母切分；连续 CJK 段长度 ≥2 拆成去重 2-gram，并保留原段作为加权 token；长度 1 保留单字；混合 `"中文 MCP"` 必须保留 ASCII token `mcp`；不引入跨语言同义词/模型改写/语义检索。「中文问英文符号名不做同义映射」写入说明与测试边界。
- `change-context.ts:33-36` 有类似 ASCII 切割逻辑，如范围允许可共用分词纯函数（不强制）。

**4.3.3 打分与阈值**

- 对标识符做 camelCase/snake_case 分段（`callerScopeAls` → `caller`, `scope`, `als`；`callers` → `caller` + 尾 `s` 规则需单测校准），token 命中分级：段精确 > 名称/限定名精确 > 段前缀 > 段内包含 > 跨段拼接包含（跨段拼接如 `callers` 于 `callerScopeAls` 显著降权且单独不能过门槛）。
- 必须有 name/qualifiedName 分段/包含命中才进入 query 结果（`callerScopeAls` 不应被 `callers` 误命中；`caller` 仍可命中）；签名/路径仅作为辅助权重，只有在 query 明确含路径特征（`/` 或 `.`）时才把 `file_path` 命中计入。
- 阈值：明确绝对下限 + 非停用词 token 的名称命中覆盖率（如 ≥1/2）或相对最高分比值；去掉机械 `0.6 * topScore`（单候选时 topScore 低导致噪声放行）。具体数值在实现时用 fixture 校准并写进测试注释/文档。
- 稳定排序：`(score desc, matchClass, filePath, startLine, stableSymbolKey)`；保留 module 符号降权但不无谓挤占；显式 `files`/`symbols` 优先，不被 query 候选挤掉。

**4.3.4 通配符与显式输入边界**

- 所有 LIKE 统一 `escapeLike`（先转义 `\`，再 `%`、`_`）并带 `ESCAPE '\'`；整串 query/CJK 分支同样转义；纯 `%`/`_`/`__` 不匹配全表。
- 显式 `symbols` 先收集全部匹配再标记截断（放 limit/分页），区分「索引中不存在」与「存在但因 maxSymbols/200 未返回」；大小写/带 `()` 输入行为明确或按需归一化并测试。
- `files` 加数量上限/分批查询（复用 `common.ts` 既有 300 分批惯例）避免 SQLite 绑定参数上限，并给 warning。

**4.3.5 结果与反馈**

新增 warning（沿用 `warnings: STRING_ARRAY`，不破坏 `outputSchema`）：

- `query-no-searchable-tokens`：query 非空但过滤后无 token。
- `query-no-matches:<n tokens>`：query 有 token 但无命中（即使 files/symbols 有结果也提示 query 未命中）。
- `query-not-applied:max-symbols`：显式 `files`/`symbols` 占满名额导致 query 未跑。
- `unmatched-symbols:<最多5个>`：显式 symbols 中确实不存在/未匹配的名称；清理换行并截断单个名称长度。
- `files-symbol-limit:<file>:<returned>/<total>`：文件符号因 maxSymbols 截断。
- 切片截断沿用每项 `sourceSlices[].truncated`（不新增与 `budget-truncated` 混淆的 `slice-truncated` 或明确汇总条件）。
- 保留 `budget-truncated`、`files-not-indexed:`、`unresolved-edges:` 等既有语义；warning payload 截断数量与长度，避免撑爆预算或含用户换行。
- 可操作提示文案依赖 Phase 1 的工具描述（解释新 warning）或 Phase 3 文本横幅；Phase 2 与 Phase 1 的描述更新需同步。

### 4.4 覆盖与状态提示（Phase 3，可选）

- 修复 `formatArchitectureToolText`（`architecture/queries/freshness.ts:240-274`）：
  - 不再因 `!freshness` 早退；先独立检查 `result.coverage?.degradedReasons`（并在 `index:status` 的 `index.freshness` 路径上同样覆盖），非空时加简短横幅（结果只覆盖已索引文件/语言，未命中不等于不存在，文本内容用 Grep/Read 核对）；
  - `freshness.state` 为 `indexing` / `stale` 时提示快照非实时、修改前 Read 核对；现有 watcher degraded 与引用文件 pending 横幅保持不变。
- `service.ts:1248` 仅在 stale 时挂 `freshness`，因此上述 degradedReasons 检查必须放在 freshness 判断之前，或让 schema 统一带 coverage；不改变 REST/structuredContent 必填字段（只改文本层）。

### 4.5 测试与验收（Phase 1+2+3）

**单测/集成测试（隔离，不碰真实配置/令牌/超级代理仓）**：

- **分词纯函数**：Unicode（中文、带重音拉丁、emoji 不作 token、`_`/`$`/`.`/`/`/`-` 边界）、停用词、长度/去重/排序/上限 16、CJK bigram 去重与上限、混合 `"中文 MCP"`。
- **排序 fixture（临时仓/内存库）**：短符号名、英文短问句、中文（含中文符号/路径/签名）、停用词与长问句、路径字母序偏置（构造 `z/` 目录）、`callers` vs `callerScopeAls`、`alphaLoadingMask loading mask` 既有预期、`verifySessionTarget.` 句末标点、`src/a.ts`/`daemon/mcp/architecture.ts` 路径、`get_user` vs `getXuser` 及 `%`/`_`/`__` 转义、2 字符标识符 `db`/`id`/`fs` 与 1 字符符号整串精确。
- **边界与告警**：显式 symbols 部分不存在/同名/大小写、files 超限分批、显式占满名额 `query-not-applied`、空结果与无 token、`maxSliceLines` 截断、预算裁剪既有断言。
- **REST/MCP/CLI 契约**：`architecture_explore` MCP 转发空结果/告警场景，`warnings` 含新 code、必填字段齐全、不增删既有字段；CLI `weave arch explore --query` 一致。
- **性能**：合成 20k symbols/90k edges 临时库纯查询路径基准，宽松阈值防 CI 噪声（见 4.3.1）。
- **引导/对账矩阵**：claude project/local/user、codex project/user、双 harness、损坏 `.mcp.json`/`.codex/config.toml`/`~/.claude.json` 判 unknown 不删、只读/EACCES、路径不存在/空路径、归档/隐藏/superagent、symlink 越界/指向共享 dotfiles、幂等 mtime、原子写。
- **Provisioning**：`ensureBuiltinMcp` 写 MCP 后块存在；coordinator factory apply 后块仍存在；角色仓（4 枚无 architecture）不写块。
- **init/uninstall**：claude 共享/local、codex/antigravity 共享/override 已有块时 `writeInstructionFiles` 保留块外内容；uninstall 孤儿块行为按裁决测试。
- **MCP initialize/描述**：`weave-architecture` initialize 返回 `instructions` 且长度 `<4096`；其余 7 个服务不含该字段；描述关键字断言；`architecture_find_symbol` FTS 行为实测测试（≥3 ASCII 完整/驼峰/下划线/中文/`.`/`$`）。
- **P3 横幅**：fresh + degradedReasons 非空、stale/indexing、`index.freshness` 路径、REST/structuredContent 不变。

**验证命令**：根 `npx tsc -b`、相关包 `npx tsc --noEmit`（web 如改动）、相关 vitest `--maxWorkers=1 --dir packages/weave-server` / `--dir packages/weave-cli`，遵守 `weave-repo-architecture-review` 自检；内置 MCP 描述变更按 `weave-ai-context` 检查文档。

**验收标准**：

1. 存量已装 `weave-architecture` 的项目（含本仓）在一次性回填/安装同步后获得 `<!-- weave-architecture:start -->` 块；任一 harness 的 local/user 档仍安装时不误删；卸载最后一个配置后移除；`weave init`/factory apply 不吞块；超级代理仓物化与 factory 重写后块保留。
2. 工具描述与 MCP `instructions` 清楚表明探索定位、短关键词/自然语言语义、字面量查 Grep、失败回退；Claude Code 验证注入，Codex 实测记录，Antigravity 记录「无 MCP 面，仅指令块」。
3. Fixture 中目标符号/关键词/中文查询能进入 top 结果，无关符号不再因子串/路径序胜出；零命中返回可操作 warning；20k 符号基准无性能回退；`architecture_find_symbol` FTS 行为与描述一致。
4. 所有相关 tsc/vitest 通过；不改变对外 REST/MCP/CLI 路径、入参与既有字段。

## 5. 分阶段实施与文件落点（建议）

| 阶段 | 内容 | 预计落点 | 依赖/注意 |
| --- | --- | --- | --- |
| P1-1 | 文案常量与指令块文案更新；三态全档位安装判定；原子写/单飞；共享同步函数供安装/卸载/provisioning 复用；`UPGRADE_TASKS` 一次性回填 + factory apply 保块；init/uninstall 交互测试 | `install/architecture-instructions.ts`、`daemon/routes/market-install.ts`、`rpg/provisioning-files.ts`、`rpg/provisioning.ts`、`daemon/startup-lifecycle.ts`（`UPGRADE_TASKS`）、`daemon/boot-background.ts`（如仍需常驻任务）、`weave-cli/src/init/*` | 核对 `UPGRADE_TASKS` 版本指纹/重试语义；并行工作区不覆盖 |
| P1-2 | MCP `instructions` + 工具/服务描述更新 | `daemon/mcp/registry.ts`、`daemon/mcp/architecture.ts`、`install/builtin-mcp.ts`、`install/__tests__/architecture-instructions.test.ts`、`daemon/__tests__/coordinator-mcp-e2e.test.ts`、`daemon/__tests__/architecture-m3.test.ts` | 需实测 Claude/Codex 注入；instructions <4096 |
| P2 | 快照内读取 + 纯 JS 分词/候选/打分/warnings 修复及独立测试文件（如 `architecture-explore-query.test.ts`） | `daemon/architecture/intelligence/explore.ts`（可选纯函数模块）、相关测试 | 先校准打分阈值；旧测试语义更新 |
| P3 | 覆盖/状态文本横幅（如批准） | `daemon/architecture/queries/freshness.ts`、`architecture-freshness.test.ts` | 修复 `!freshness` 早退；先看 P2 实测噪声 |
| 文档 | `docs/DECISIONS.md:19`、`docs/ARCHITECTURE-DETAIL.md:1383`、`docs/FEATURES.md:51,55`、`CLAUDE.md:111`、内置 `weave-architecture` SKILL.md（`packages/weave-templates/.../SKILL.md`） | 按 `weave-ai-context` 自检；变更行为须同步 | 实施后随各阶段同笔或紧跟更新 |

说明：以上仅是预计落点，实施前按当前并行工作区状态重新核对文件归属，不覆盖他人未提交改动；不在本计划中自动提交/推送。

## 6. 风险与待裁决

1. **项目文件自动写入与共享跟踪文件**：回填会为用户项目写指令文件；`targetInstructionFile` 可能写共享且被 git 跟踪的 `CLAUDE.md`/`AGENTS.md`（本仓即 90KB 跟踪文件），产生未提交 diff；是否改为优先本机档（`CLAUDE.local.md`/`AGENTS.override.md`）或仅在块已存在时刷新、首次需确认，待裁决。符号链接越界默认跳过；删除空 symlink 不写空目标。
2. **回填触发方式**：推荐 `UPGRADE_TASKS` 一次性 + 安装/卸载/provisioning 同步；若要求在每次启动对账，需接受项目遍历成本并做逐项目失败隔离（不污染全局 `bootReadiness`）。
3. **宿主对 MCP `instructions` 支持不一**：Claude 有证据，Codex 需实测，Antigravity 无 MCP 面；不支持时不能把引导效果归功于 `instructions`。
4. **query 语义变更是行为变化**：排序/阈值调整可能改变既有调用结果；用回归 fixture 锁定精确匹配、符号名命中与预算行为；不改变 REST 契约；`architecture-m3.test.ts:515-540` 旧预期需更新。
5. **检索实现取舍**：推荐快照内读取 + JS 打分，若大仓基准不达标再考虑 SQL 预过滤/FTS；不能依赖 `symbols_fts` 的 trigram 做短词/路径/签名/CJK 检索。
6. **项目范围**：超级代理仓自动物化 `weave-architecture`，需与 factory apply 协调并纳入对账；隐藏/角色仓是否跳过待确认；归档项目不在 `list()` 内不处理。
7. **模型行为无法用代码强制**：引导与描述降低误选概率，但不能保证宿主每次优先选 MCP；验收以工具可用、描述准确、检索/反馈有效为准。
8. **当前会话 MCP 连接可能波动**：若 `weave-architecture` MCP 暂时连不上（ECONNREFUSED 类），这是环境连接状态而非能力缺失；引导应包含回退到 CLI `weave arch explore`/Grep/Read 的说明。

## 7. 批阅决策项

- [ ] 批准计划范围（Phase 1 + Phase 2，Phase 3 可选）？
- [ ] 回填触发：A. `UPGRADE_TASKS` 一次性回填 + 安装/卸载/provisioning 同步（推荐）；B. 仅安装/卸载开关时写（最小，但存量需重拨）；C. 每次 daemon 启动遍历对账（需接受成本与隔离失败）
- [ ] 共享跟踪文件策略：A. 沿用现有目标选择（可能改跟踪的 `CLAUDE.md`/`AGENTS.md`）；B. 优先写本机档（`CLAUDE.local.md`/`AGENTS.override.md`，避免 git diff，需核对各 harness 实际加载语义）；C. 仅更新已存在块/首次需用户确认
- [ ] 是否上线 MCP 服务 `instructions`（Claude 已验证有消费面，Codex 需实测；不支持者以描述 + 指令块为主）？
- [ ] Phase 2 检索路线：A. 快照内读取 + 纯 JS 分词/打分（推荐）；B. 保留 SQL LIKE/FTS 候选检索（按修正规则处理 trigram/转义/候选上限，改动更大且更易漏召回）
- [ ] `weave uninstall` 是否同步剥离架构指令块？
- [ ] 是否做 Phase 3 覆盖/状态横幅（需修 `formatArchitectureToolText` 早退）？
- [ ] 对账是否纳入 `superagent`/隐藏项目、跳过角色仓？
- [ ] 实施后是否按既有规则同步 `DECISIONS.md` / `ARCHITECTURE-DETAIL.md` / `FEATURES.md` / `CLAUDE.md` / `weave-architecture` skill？