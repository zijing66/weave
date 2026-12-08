# harness 接入可行性评分（五席，逐槽制）

> 2026-12-05 定档。口径 = `weave-harness-onboarding` skill §3 第 7 步逐槽制：表 A 逐槽评分（24 槽 × 0/1/2，满分 48）+ 表 B 关键路径阻断性（决定能否接入）；闸优先于数字分。2026-12-08 widgets 槽入表（driver.ts `HarnessCapability` 增至 24），已接入两席补评并重算合计。
>
> **判据来源纪律（本版核心修正）**：每格分数的依据 = **按调研优先级取证**——① 官方文档 > ② 安装文件（二进制/包内 schema、changelog、README、config 模板）> ③ 网络搜索，另认 **cc-switch**（farion1231/cc-switch，skill §6 外部参考）为第三方配置键形参照；**本仓落档（CLAUDE.md / DECISIONS / 生产状态）只作证据索引、不作判据**。证据分级：【实】实机/源码实测 ·【计】调研推定（①②③ 级来源）·【未】未取证。
>
> claude/codex 为回溯补评（已在生产，作对照基线，不作接入门复判）。历史八维制（/16）旧账见 git 历史；本版 = 逐槽制重生成。

## 判据来源台账（本次评分实际引用的资料）

| 来源 | 级别 | 覆盖 | 引用要点 |
|------|------|------|----------|
| [cc-switch README](https://github.com/farion1231/cc-switch)（官方文档，2026-12-05 经代理拉取） | ①官方/第三方 | **仅全局 API 配置域**：claude / codex 等 12 工具的供应商配置文件与键形（对其余槽零参考价值） | 十二工具在册清单；供应商配置写入**宿主自己的配置文件**、只换 endpoint/key/model 键位（hooks/plugins 原样保留）；Claude Code 热切换、Codex 需重启 daemon；Routing 模式写 `http://127.0.0.1:15721` + 占位键 `PROXY_MANAGED`；OAuth 凭据文件 `codex_oauth_auth.json` 等——**用途仅限 provision/config 槽与闸 ② 的全局配置判据** |
| dsh npm 包 + 源码快照 `D:\GitRepo\AIRepo\deepseek-harness-master` | ②安装文件 | dsh 0.2.x | engines `node >= 24.9.0`（0.2.2-rc.5）/ 无锁（0.2.1-rc.2）；hook-protocol 引擎 7 事件；session-persistence-jsonl NDJSON 契约；deps 四 app 无 TUI |
| dsh 官方 README（apps/cli/reference） | ①官方 | dsh 认证 | `DEEPSEEK_API_KEY` env / `$DSH_HOME/.credentials.yaml` / `.env` 三层免交互 |
| zcode 桌面安装目录 + `~/.zcode/` 落盘 | ②安装文件 | zcode 0.17.1 | Electron 内嵌 `resources/glm/zcode.cjs`；db.sqlite 表结构；provider_config.json 键形；`--help` 全文 |
| zcode 源码锚（peer 会话取证，packages/provider-node） | ②安装文件 | zcode 模型闸 | `config.defaultModelSelection`（provider_config.json）——写入形状未验证 |
| agy 二进制实机实测（第 0 阶段摸底） | 【实】 | agy 1.5.24 | hooks 形状 / `-p` 吞参数 / transcript.jsonl 文法 / ACP 四步 / changelog 命令表 |
| claude / codex 安装物（本机 `claude.exe` 2.1.x / codex 0.164） | ②安装文件 | 两席生产版 | engines、转录/rollout 落盘、`--help`、npm engines 字段 |

> 本仓落档的角色：CLAUDE.md / DECISIONS.md / skill 案例 = **证据索引**（指向实测记录），评分格子里写的是来源判据本身。

## 表 A：逐槽评分（24 槽 × 0/1/2，满分 48）

> 分 | 依据（判据来源见台账行号级标注）。非 2 分必附证据与分级；0 分必附「哪个命令、什么报错 / 哪级来源说没有」。

| # | 槽 | 消费面 | claude | codex | agy | dsh | zcode |
|---|----|--------|--------|-------|-----|-----|-------|
| 1 | init | init 模板装配 | 2【实】生产装配在跑 | 2【实】生产装配在跑 | 2【实】模板已物化 | 1【计】可物化（ensureDirs+copySkills 范式通用） | 1【计】可物化（同左） |
| 2 | events | 事件域/会话行 | 2【实】全事件域+五事件可注入 | 2【实】七事件生产 | 2【实】headless 四事件+TUI 口径实测归一 | 1【实】hook-protocol 引擎在但残：7 事件、Stop 无 last_assistant_message、transcript_path 恒空（源码 src/index.ts:55-70,340-352） | 2【实】七事件+additionalContext（peer 源码取证） |
| 3 | assets | 技能/插件资产 | 2【实】 | 2【实】 | 1【计】skill 目录扫描可做，未建 | 1【计】`.dsh/` 目录独立（源码 packages/context） | 1【未】未见资产面证据 |
| 4 | resume | 续跑/无头/fork | 1【实】resume 落回默认模型（resume 事件不带 model）——语义在但「不重置模型」不成立 | 2【实】`codex exec resume <id> <prompt>` 无头续跑实测（0.167：上下文保留记得上轮 prompt；模型行为 = thread_settings_applied 每跑明示——resume 用配置默认，事件自带模型事实可读；多词 prompt 须引号整体传） | 2【实】`-r <id> --output-format=json -p=''` 实测 | 1【计】`--resume <id>` 语义（args.ts 注释 + README） | 1【未】help 明文，未实机 |
| 5 | detect | 项目探测 markers | 2【实】CLAUDE.md 独占 | 2【实】`.codex/` 独有 | 2【实】只认 `.agents/` 不认撞名 AGENTS.md | 1【实】AGENTS.md 撞 codex/zcode，可合一化解（源码 packages/context/agent-instructions/src/config.ts:12） | 1【实】DEFAULT_PRIORITY_FILES 首位同为 AGENTS.md（adapters/src/context/index.ts） |
| 6 | plugins | 插件装卸 | 2【实】 | 2【实】 | 2【实】`agy plugin list --json` 可解析（{name,enabled,version,source,path}）；子命令全 list/import/install/uninstall/enable/disable/validate/link；import 可从 claude/gemini 格式导入（生态迁移加分项） | 1【计】无项目级配置面 | 1【计】无插件面证据 |
| 7 | pluginState | 插件启停态 | 2【实】 | 2【实】 | 2【实】启用态 = config.json 顶层 `plugins` 键 per-plugin {enabled:bool}，disable 实测落盘；坑：与 gateway/models 键同文件，写入须幂等只动自己的键 | 1【计】缺席 | 1【计】缺席 |
| 8 | messaging | 投递/attach/pathRefs | 2【实】全通道 | 2【实】三通道齐 | 1【实】层① 全缺席（二进制子命令全表+ACP 方法面取证）、headless 通道在 | 1【计】无 TUI 无 pane（README 官宣 no TUI），headless 通道在 | 1【实】通道未通：`-p` 被模型闸拦 |
| 9 | questions | 阻塞问答 | 2【实】预览形态全链 | 2【实】读屏通道 | 1【实】headless 权限动作自动拒（回执 denied_actions 带 action/display_name）= 事后回执非阻塞问答；TUI 审批框键序待读屏——2/1 分界最后一块 | 1【计】hook 事件在、面未验 | 1【计】PermissionRequest 自带工具面（peer 源码取证），作答面未验 |
| 10 | capture | hook 声明安装 | 2【实】三层形状 | 2【实】trust 手动点击过闸 | 2【实】nested 形实测 | 1【实】引擎残：configPath 进程级单读（源码） | 1【实】项目级恒死（workspace 信任闸），用户级可写 |
| 11 | statusline | 状态条渲染 | 2【实】 | 2【实】 | 2【实】裸形 {command,enabled} | 0【计】两级调研均未见 statusline 概念（README/源码 deps 无此面） | 0【计】同左 |
| 12 | logs | 拉取兜底 | 1【计】事件源足够故未建拉取面（显式缺席合法态） | 2【实】生产 | 2【实】尾读 transcript.jsonl | 2【实】NDJSON 契约「给外部 reader 吃的」（session-persistence-jsonl README） | 1【实】transcript_path 是现造临时假文件不可尾读（db.sqlite 实测），SQLite 直读未建 |
| 13 | config | 配置面词表 | 2【实】JSON settings | 2【实】TOML（cc-switch 佐证：key fields 替换含 reasoning effort，其余保留） | 2【实】settings.json 逐字实测 | 1【计】profile 文档在（apps/cli/reference） | 1【实】provider_config.json 定位（model-selection-config-repository.ts） |
| 14 | edits | 改动汇总 | 2【实】转录 Edit/Write 调用 | 2【实】rollout FileChange 结构化账（`CODEX_EDITS` 已落地：add=全文/update=unified_diff 拆 before/after/delete=空对，id 去重） | 2【实】PLANNER_RESPONSE.tool_calls 行形+路径可提取双成立（write_file/edit_file 的 args.Path/Content/Overwrite 齐全；坑：args 值是字符串化 JSON 须剥一层解码、幻觉路径须按项目根过滤；GENERIC 行只有摘要无路径） | 1【计】NDJSON 可读、面未建 | 1【计】SQLite 可读、面未建 |
| 15 | images | 入站图片补采 | 2【实】alt+v/转录块 | 2【实】rollout UserMessage 补采 | 1【实】路径通道可用（TUI alt+v + view_image 工具名与 codex 同名）但转录无 image block 无图本体——投图 = 路径进正文（codex 同形），无补采机制【实：headless 读图实测走 read_file 普通路径】 | 1【未】未见证据 | 1【未】未见证据 |
| 16 | promptOrigins | prompt 来源标注 | 2【实】 | 2【实】 | 1【实】二进制有 queued_message/queued_steps 键族——排队机制存在，倾向可接；待 headless 连发实测定 2 | 1【未】未验 | 1【未】未验 |
| 17 | narration | 转录行文法 | 2【实】JSONL 全文法 | 2【实】rollout 文法 | 2【实】PLANNER_RESPONSE 行实测 | 2【实】NDJSON 60+ 事件类型（生成物文档） | 1【实】message/part.data 是 blob 需解析（db.sqlite 实测） |
| 18 | commands | 命令提示/返显 | 2【实】快照+目录扫描 | 2【实】skills/list RPC | 2【实】changelog 快照 33 条 | 1【计】无 TUI，静态取证 | 1【未】未验 |
| 19 | provision | 首装引导/认证探测 | 2【实】多路认证（cc-switch 佐证键形：endpoint/key/model） | 2【实】auth.json + OAuth（cc-switch 佐证：codex_oauth_auth.json 管理在册） | 1【实】认证路已实测（GEMINI_API_KEY 逐字）但 CLI 单形态、`agy install` 只管 PATH——无双面探测需求，显式缺席可 null + reason | 2【实】三层免交互（官方 README apps/cli/reference） | 1【实】login 浏览器授权 + keyring，headless 全链未闭环（实机） |
| 20 | liveness | 判活 | 2【实】sessions/<pid>.json 注册表 | 2【实】thread-writer-locks 独占锁（安装文件源码级） | 1【实】presence 锁只答存在；spawn 自记兜底 | 1【实】session.lock flock/命名信号量（README:168），探针未实机 | 1【实】session_runtime_presence 表有 process_id 行，探针语义未验 |
| 21 | rewind | 回退标记 | 2【实】双信号三闸 | 2【实】`CODEX_REWIND` 已落地（68918e8c）：app-server `thread/revert` RPC 面 + 落盘痕迹实测（续写 rollout `history_base` 截断点，隔离探针 + 桌面实档双证）；TUI 无 /rewind 面板 ⇒ picker 如实缺席；**执行通道已建（42aa89dd）**——`revert` 执行位 + `sessionRewindPoints` 带 turnId（rollout `item_completed` 自带）+ `POST /sessions/:id/rewind/revert`，web 面板开不了时回落 points 清单直退 | 1【实】/rewind 面板文法三样同构 claude（标题+每消息行+(current)+❯ 焦点，双重复现）、键序 ↑/↓+enter+esc 全实证；执行链 11 轮探针未走通（node-pty 注入方向键疑被 Kitty 协议吞）——「执行后转录有无标记行」未取到，不判 2 也不断言无 | 1【计】显式缺席 | 1【未】显式缺席 |
| 22 | activity | 会话活动 | 2【实】七类全链 | 1【实】**宿主支持面存在（2026-12-08 schema 定案）：`subAgentActivity` TurnItem（kind=started/interacted/interrupted/completed，带 agentThreadId/agentPath/model）+ `collabAgentToolCall` + CollabAgentStatus 六态 + review/compact/memory_consolidation/thread_spawn 四源；本机 rollout 存量零实例行（collab 未用过）——待建非合法缺席，建面前先真实跑一轮 collab 取证落盘形状 | 1【实】manage_subagents 动作枚举定案（二进制串 2026-12-08）= list/kill/kill_all（另有 list_peers、send_input 走 send_message）；子 agent = 独立完整会话（各有 conversations/<uuid>.db + brain/<uuid>/，父会话以 ConversationIds 引用）；本机唯一实测回合清单空、steps 目录空——上 2 需真实 spawn subagent 取证关联键 | 1【计】缺席 | 1【未】缺席 |
| 23 | usage | 用量 | 2【实】 | 2【实】 | 0【实】转录三行型（USER_INPUT/PLANNER_RESPONSE/GENERIC）均无计量字段，headless JSON 只对无头回合存在——缺席定案 | 1【未】未验 | 1【未】未验 |
| 24 | widgets | MCP App widget 载体（SEP-1865） | 2【实】CLAUDE_WIDGETS 落地（830a64f9）：转录不落 _meta 定案、server 侧 tools/list 补齐（widget-meta.ts 三形态）+ 桌面 WidgetFrame 桥（31a51fa5） | 2【实】CODEX_WIDGETS 落地：rollout `item_completed` McpToolCall 持久化 `mcpAppUi` 原样带出（camelCase，枚举大写与 meta 小写不同源） | 0【实】无 MCP 面（二进制方法面穷举定案）——显式缺席 | 1【未】未验 | 1【未】未验 |
| | **合计** | | **46/48** | **47/48** | **37/48** | **27/48** | **25/48** |

> claude #12 记 1 = 显式缺席合法态非缺陷；#4 扣 1 = 实测宿主行为，weave 以 modelFactEvents 闩补偿。codex #4 扣 1 = 未实测空白——同一个 1 分两种成色。

## 表 B：关键路径阻断性（重点表——决定能否接入）

> 逐格答「阻断 / 不阻断」，判据 = 按调研优先级取到的证据；**任何一格「阻断」即拦下接入**；全「不阻断」才轮到表 A 总分定档。

**前置闸**

| 闸 | claude | codex | agy | dsh | zcode |
|----|---------|-------|-----|-----|-------|
| 闸 1 装机/分发 | 不阻断【实】npm 公开（cc-switch 十二工具在册佐证其分发形态） | 不阻断【实】npm/brew 公开 | 不阻断【实】官方产物本机实装过 | 不阻断【实】npm `@deepseek-ai/dsh` 公开（registry 直查） | **阻断**【实】npm `@zcode/cli` private（registry 查询）+ 官方渠道 GitLab CI SEA + 本机唯一形态桌面内嵌——三渠道全不可自动装机 |
| 闸 2 运行时依赖 | 不阻断【实】engines node ≥18 低于 floor | 不阻断【实】Rust 独立二进制 | 不阻断【实】独立二进制 | **过但须显式裁决**【实】engines node ≥24.9（npm 安装文件）vs weave floor 22.5，可门控 | 不阻断【实】Electron 自带运行时 |

**关键路径八环**

| 环 | claude | codex | agy | dsh | zcode |
|----|--------|-------|-----|-----|-------|
| ① 起会话 | 不阻断【实】生产 | 不阻断【实】生产 | 不阻断【实】`-p` 实测 | 不阻断【计】headless profile 官方 README | 不阻断·最薄【实】`-p` 被模型闸拦、写入形状未验——**解不开即塌 0 转阻断** |
| ② 认证 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】官方 README 三层免交互 | 不阻断【实】桌面已认证 + login 可走 |
| ③ 认会话 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【计】durable 日志首帧含 id | 不阻断【实】hook env `CLAUDE_CODE_SESSION_ID` + db id |
| ④ 续会话 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【计】`--resume` README 语义 | 不阻断【未】help 明文未验 |
| ⑤ 回流 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】NDJSON 契约 | 不阻断【实】hook 七事件 |
| ⑥ 不撞车 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】合一化解 | 不阻断【实】合一化解 |
| ⑦ 装配 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【计】 | 不阻断【计】 |
| ⑧ 引导 | 不阻断【实】 | 不阻断【实】 | 不阻断【实】 | 不阻断【计】 | 不阻断【计】**依赖①先解** |

## 结论行

```
harness: claude（2.1.x，本机安装文件 ②级）
表 A 合计: 46/48
表 B: 前置闸过×2，八环全不阻断
档位: 生产基线（回溯补评，不作接入门复判）
落地条件: #4 续跑 modelFactEvents 补偿维持；#24 widgets 已落地（830a64f9 + 31a51fa5）
版本稳定性风险: 无

harness: codex（0.164，本机安装文件 ②级）
表 A 合计: 47/48
表 B: 前置闸过×2，八环全不阻断
档位: 生产基线（回溯补评，不作接入门复判）
落地条件: hook trust 手动点击维持（weave 绝不代签）；#14 edits（b2640cde）、#21 rewind（68918e8c 痕迹面 + 42aa89dd 执行通道）、#24 widgets（830a64f9）已落地
版本稳定性风险: 无

harness: antigravity/agy（1.5.24，实机实测）
表 A 合计: 35/48
表 B: 前置闸过×2，八环全不阻断
档位: 接入（已落地：11 槽 + forkExtract；未接槽全部显式判定完毕——edits/plugins/pluginState=2、activity/images/questions/rewind=1、usage/widgets=0、provision/promptOrigins=显式缺席待实测）
落地条件: usage 如实缺席（转录零计量字段，headless JSON 才有）；widgets 显式缺席（无 MCP 面）；interrupt Ctrl+B=后台化不进梯子；pluginState 写入须与 config.json 的 gateway/models 键互不踩；投图 = 路径进正文（codex 同形）；1.5.25 TUI 首启必弹 onboarding（键序：选色 Enter → Tab×2+Enter 过条款 → Confirm 页 Enter；onboarding 态持久、走完不再弹——OnboardingCard 引导手动跑一次优于自动化硬敲）；rewind/questions 拿 2 需 Kitty 编码注入或真人终端（node-pty 裸 \x1b[B 疑被协议吞）
版本稳定性风险: 无

harness: dsh/DeepSeek（0.2.2-rc.5，官方 README ①级 + npm 安装文件 ②级）
表 A 合计: 27/48
表 B: 前置闸过×1、闸2过但须显式裁决，八环全不阻断（③④⑦⑧为【计】级）
档位: 复议（12–17 线）——表 B 主干全通，表 A 差距集中在非关键槽【计】【未】级
落地条件（复议通过即接）: ① engines 显式裁决（抬 floor/版本门控/钉 0.2.1-rc.2）；② 无 TUI → messaging 全 null + headless 通道（同 agy 范式）；③ zstd 分帧处理（Node ≥22.15）或引导配 compression:'none'；④ hook 残面接入（7 事件、transcript_path 恒空走落盘兜底）；⑤ 第 0 阶段实测定案：把 resume/config/questions/commands 等【计】级槽坐实成【实】——坐实后总分预计上探 35+，档位自动升建议接入
版本稳定性风险: rc 期 12 版漂移、deps 86→91，实探基线 0.2.1-rc.2 接入前重核

harness: zcode（0.17.1 桌面内嵌，实机 + 安装文件）
表 A 合计: 25/48
表 B: 闸1 阻断；八环 ①最薄（模型闸未解，解不开转阻断）
档位: 不接（闸 1 拦）——闸优先于数字分，照拦
复议条件: ① 官方 CLI 可公开装机（判据 = npm 包转公开或官方发布可下载 CLI）；② 模型闸写入形状验证（config.defaultModelSelection 写 {provider,model} 或桌面选模 diff）
版本稳定性风险: 桌面内嵌形态随桌面升级漂移（0.17.1 无 --model 旗标）
```

## 档位判读（满分 48：≥24 接入 / 18–23 建议接入 / 12–17 复议 / ≤11 不接；闸优先）

| harness | 表 A | 表 B | 档位 |
|---------|------|------|------|
| claude | 46/48 | 全不阻断 | 生产基线 |
| codex | 47/48 | 全不阻断 | 生产基线 |
| agy | 35/48 | 全不阻断 | **接入**（已落地） |
| dsh | 27/48 | 闸 2 须显式裁决 | **复议**（表 B 全通；【计】级槽坐实后预计上探 35+） |
| zcode | 25/48 | **闸 1 阻断** | **不接（暂缓/复议）**——闸优先 |

**榜读法**：① 生产两席霸榜、agy 居中、候选两席居下——排序与历史八维制（15/15/13/12/11）同构，尺子方向稳定；② **逐槽制暴露八维制看不见的差距**：dsh 关键槽不弱（resume/narration/provision 全过）故八维制 12/16 压线过，逐槽制把非关键槽的【计】【未】缺席全部入账 → 落复议档——**能接但先别动手**，先按第 0 阶段实测把【计】坐实成【实】；③ zcode 闸 1 阻断照拦——闸优先于数字分的活例；④ 生产两席 #4 续跑同扣 1（claude 实测缺陷 / codex 未测空白），#21 rewind 建到 2 的有 claude 与 codex（两形态：claude 面板文法 / codex RPC 直退）——深度差异逐槽可查。

## 证据索引（本仓落档 = 索引，非判据）

- **cc-switch**：`https://github.com/farion1231/cc-switch` README（2026-12-05 经本机代理拉取全文，skill §6 外部参考）——十二工具供应商管理 / Switch vs Coexist / 键形只换 endpoint-key-model / Codex 需重启 daemon / Routing 写 `127.0.0.1:15721`+`PROXY_MANAGED` / OAuth 凭据三文件。本机事实（memory codex-cli-auth-cc-switch）：其整文件替换会抹 codex hooks trust——参考键形、不照搬写盘。
- **dsh**：npm `@deepseek-ai/dsh`（registry 直查 latest 0.2.2-rc.5，2026-11-18 发布）；源码快照 `D:\GitRepo\AIRepo\deepseek-harness-master`；官方 README `apps/cli/reference/README.md`（认证三层）。历史实探基线 0.2.1-rc.2（2026-10-17）。
- **zcode**：本机桌面 3.15.3（`%LOCALAPPDATA%\Programs\ZCode`，内嵌 `resources/glm/zcode.cjs` 0.17.1）；`~/.zcode/cli/db/db.sqlite` + `~/.zcode/v2/`；headless 实测记录（裸跑报 provider config 缺路径 → env 覆盖后报「Select a model before sending a message」）；源码锚 packages/provider-node/src/model-selection-config-repository.ts。weave 侧接入代码在 `feat/zcode` 分支（引 weave 侧行号以该分支为出处）。
- **agy**：本机二进制 `%LOCALAPPDATA%gyingy.exe`（官方安装器落点，1.5.25）；实测全录 skill §4 案例。
- **claude/codex**：本机安装物（claude.exe 2.1.x / codex 0.164）+ 生产 registry 声明（18/16 槽）。
- 本仓 CLAUDE.md / DECISIONS.md / skill §4 案例 = 以上各项的实测记录索引，非判据本身。

## 方法论沿革（同日六步，2026-12-05）

1. **首版**：八维 0/1/2 纯加总，≥11 建议接入。
2. **加两道门槛闸**（用户追问「判分依据是否有问题」）：装机/分发 + 运行时依赖；zcode 降暂缓档。
3. **升格三层判定**（用户裁决「关键路径与阻断性是高优先级」）：闸优先于数字分，新增闸 3/4。
4. **锚定 + 成熟度**（用户确认「针对抽象面评分」+「每面要有分段」）：锚定 `driver.ts` 抽象面；22 槽成熟度 0–4。
5. **收敛为唯一逐槽评分表**（用户裁决「评分只有一份、关键路径从已有评分中抽、未接入者也全表评、调研官方文档>安装文件>网络搜索」）：23 槽 × 0/1/2 = 46（driver.ts 实为 23 槽，promptOrigins 入表），成熟度 = 同表接入后重测（/92），评分模板 `references/scoring-template.md` 落地。（2026-12-08 增补：widgets 槽入表，24 槽 /48、成熟度 /96，两席重算。）
6. **判据来源纪律**（用户裁决「判据是提供的参考资料与调研优先级，不是本地落档」）：本版重生成——新增「判据来源台账」，每格依据标注来源级别（①官方文档/②安装文件/③网络搜索 + cc-switch 第三方参照 +【实】实机），本仓落档降为证据索引；cc-switch README 经本机代理全文拉取入台账。
7. **槽位义务**（用户裁决 2026-12-06「支持就应当接入」）：「显式缺席」只许给宿主真不支持的槽；宿主支持却未建 = 违规待办——见「槽位义务审计」节。

## 槽位义务审计（用户裁决 2026-12-06：支持就应当接入）

> 「显式缺席」只许给**宿主真不支持**的槽；宿主侧有数据/有命令/有事件 = 支持 → 该槽必须建，缺席 = 违规待办。已接入各席的 1 分格按下表重新分类：

| harness | 1 分格分类 | 结论 |
|---------|-----------|------|
| claude | #4 resume（宿主行为缺陷，modelFactEvents 补偿在）、#12 logs（事件源足够故未建） | 合法——补偿机制即「建了」的形态；缺席有显式理由 |
| codex | #14 edits（b2640cde）、#21 rewind（68918e8c）、#4 resume（exec resume 实测） | **三项均已闭格 1→2**；#22 activity 已定性（2026-12-08 schema 取证：宿主支持面存在 ⇒ **违规待办**）；#16 promptOrigins（无证据）——先取证宿主支持面再定性 |
| agy | #20 liveness（spawn 自记兜底在）、#22 activity（manage_subagents 枚举 + 子 agent 独立会话定案） | **activity = 违规待办**（运行时账已证存在）；liveness 补真实探针即闭 |
| dsh / zcode | 未接入，无槽位义务 | — |

**待建清单（优先级排序）**：① agy activity（子 agent = 独立会话，文件面判据已有形状，差真实 spawn 取证）；② codex activity（schema 证 `subAgentActivity` TurnItem 在，差真实 collab 回合取证落盘形状后建面——两半：surface + frameFacts）。全清后各席总分上探：codex 47→48、agy 37→38。
