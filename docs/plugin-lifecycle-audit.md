# 插件生命周期核对报告（开发 → 安装 → 装载 → 使用）

> 只读核对，2026-12-01。证据 = 代码亲核（file:line）+ 测试实跑（见 §5）+ 活体验证（git 网络、活数据目录探针）。
> 三态口径：**通过**（链路真实闭环）/ **漂移**（能用但与文档/预期有出入）/ **断裂**（链路走不通）。
> 修不修等用户裁决——本报告只给断点清单与建议修法，未改任何代码。

## 总评

**运行链路真实闭环，无功能断裂；主要债务在开发指引文档（SKILL.md/PLUGIN-SPEC 已滞后于现网）+ 一个潜伏装载缺陷。** 安装/装载/使用各链路测试全绿、活体验证通过；开发指引有 4 处文档漂移（§1）+ 2 处入口描述过时（§2），另有 loader 不滤文件条目的幽灵条目缺陷（潜伏，§6.1）。断点清单见 §6。

## 1. 开发环节（weave-plugin-creator skill 指引 vs 现网代码）——漂移（文档债，代码本身无断裂）

权威基准：manifest/handler schema = `weave-core/src/types.ts:107-245`；装载校验 = `plugin-loader.ts:411-606`；文档 = SKILL.md（weave-templates 内置 skill）与 `docs/PLUGIN-SPEC.md`。

| 核对点 | 权威实现 | SKILL.md / PLUGIN-SPEC 说法 | 结论 |
|---|---|---|---|
| manifest schema | `types.ts:207-245`（manifestVersion=1 / id 正则 / semver / rules / handlers / requires / templates / mcpServers / subscribe / statusline / config） | 字段表基本一致；两份文档均漏列可选 `statusline`（types.ts:241） | 基本一致（漏列可选字段） |
| 事件值域 | `HARNESS_EVENT_UNION`（core harness.ts:143）= claude 17 ∪ codex 11，loader 据此校验 `requires.events`/`subscribe.events`（plugin-loader.ts:453,496） | 两份文档写死「九事件」（SKILL.md:78、PLUGIN-SPEC:89）。九事件是子集仍能过校验，但规范名滞后 | **漂移**（兼容性漂移：按文档生成仍能装载） |
| handler 类型 | 6 型：log/webhook/inject/manual/plugin/**classify**（types.ts:117-160） | 两份文档只列 5 型。**classify 不写是 2026-10-23 裁决本意**（收敛进编排、Schema 保留兼容读、文档不再教）——非漂移 | 一致（符合裁决） |
| timeoutMs 默认 | `types.ts:182` default **5_000**（注释言明预算须小于宿主 hook 窗口） | SKILL.md:74,157 写「默认 5000」✔；PLUGIN-SPEC:84,149 两处写「默认 10s」✘ | **漂移**（PLUGIN-SPEC 与其「唯一权威规范」自冲突，误导 AI 生成者） |
| inject 白名单 | claude 5 事件 + source 必须落具体 harness（`any` 拒绝，registry.ts:111-118） | 白名单一致；`any` 拒绝未提 | 基本一致 |
| 校验红线 | loader rejected 闸（manifest/事件/规则/handler 交叉校验，`plugin-loader.ts:429-485`）+ 回滚语义（:417-427） | PLUGIN-SPEC §9 八项 smoke 清单一致 | 一致 |
| 扫描位置 | `<data>/plugins/<id>/`（dataRoots 三档制，db/paths.ts） | 两份文档写 `<configDir>/weave/plugins/`（SKILL.md:141、PLUGIN-SPEC:158）——**缺 `data/` 一级**，人肉放置会放错位置不被扫描 | **漂移** |
| 验收样本 | `src/hooks/__tests__/fixtures/changelog-reminder/` 四件齐全 | 验收测试固定在 `plugin-loader.test.ts:413`「AI 生成验收」describe，全绿 | 一致 |

## 2. 安装环节——通过（漂移：文档入口描述过时 + 一个潜伏装载缺陷见 §6.1）

- **installPlugin**（`plugin-installer.ts:136-190`）：本地目录 / git URL 双路；git 走 `spawn('git', ['clone','--depth','1',…])`（:145，数组参数免 shell 转义、`windowsHide:true`、60s 超时）→ 扫描 weave-plugin.json → 复制进全局根（剔除 node_modules/.git，路径穿越防护 :165）→ 写 installed.json（同 id 覆盖更新）。
- **Windows 可用性活体验证**：`git ls-remote https://github.com/zijing66/weave.git` 实测通（2026-12-01）；spawn 数组参数无平台分叉，`isGitSource` 对盘符路径判 false 有测试固化（installer.test.ts:69）。
- **REST 面**：`POST /hooks/plugins`（hooks-admin.ts:161-176，装完 `reloadAll()` 立即生效）、`POST /hooks/plugins/:id/uninstall`（:179-194）、`POST /hooks/plugins/rescan`（:198）。GET 列表 rejected+error 原样透出（:139,152-158）。
- **MCP 面**：weave-projects 的 `install_plugin`/`uninstall_plugin`（mcp/projects.ts:105,119）转发上述同一路由，对账测试覆盖（registry.test.ts:358-359,567-568）。
- **dashboard 插件区**：安装入口批 6 起只留「内置仓 + 资源市场」两条（HooksPluginsSection.tsx:35 注释，粘贴本地/git 的输入框已撤；后端 POST 保留）——**SKILL.md:141 仍宣传「dashboard 插件区『安装』支持本地目录 / git URL」，描述过时**（现走 MCP `install_plugin` 或 REST）；卸载走 ConfirmDialog。市场导入 `POST /market`（kind=dir|git）→ web `importMarketDir/importMarketGit`。
- **pruneInstallTmp**：daemon 启动挂载（start.ts:179 / dev-entry.ts:209），只清 `install-*` 残留（installer.test.ts:137-155 全绿）。
- **`exportPlugin` / `searchPlugins`**：实现在 `plugin-installer.ts:210,276`，经 `src/index.ts:273-281` 桶导出（注释言明「供 dashboard / REST 层调用」）——**但当前 dashboard 与 REST 路由都没有消费这两个函数**（web 无调用、hooks-admin.ts 无 export/search 端点）。PLUGIN-SPEC:169 与 SKILL.md:153 承诺的「导出经 dashboard/REST」对现网不成立，见 §6.3。

## 3. 装载环节——通过

- **热重载**：chokidar（plugin-loader.ts:5,283-324），`watchRoots(debounceMs=1000)` 防抖 1s；handler 热替换用 `?t=${Date.now()}` 查询串破 ESM 缓存（:476,503）；不存在的根不挂 watcher、靠 rescan 兜底（:286-291，测试 :574 固化该边界）。
- **rejected 上报四路**：bus 帧 `plugin.reloaded`（:401-409）→ SSE → web 实时刷（HooksPluginsSection.tsx:72-82 订阅）；HTTP GET 原样带 error；dev 启动控制台（dev-entry.ts:241-243）；MCP tools 列表。
- **market 根**：内置仓落 `<data>/market/weave/`（builtin.ts:19-21）→ ensureBuiltinMarket 先于 loadAllPlugins（start.ts:237-261，wiring 测试守卫）；market-roots 测试 8 用例全绿。
- **测试实跑**：plugin-loader 19 + installer 8 + market-roots 8 + toolkit-loader 6 + plugin-project-state 6 = **47 用例全绿**（2026-12-01，vitest --maxWorkers=1）。

## 4. 使用环节——通过

- **inject**：入池(injected) + 注入会话（dispatcher.ts:279-308），crossProjectOnly 未镜像场景走 outbox 顺延（:305）；60s 去重（DEDUPE_WINDOW_MS :72）+ 防递归标记 `<!--weave-dispatch-->`（match.ts:4）。
- **log**：只发 bus、不落 dispatch 行（:277，测试 :226）。
- **webhook**：出站 POST + HMAC-SHA256 签名头（handlers/webhook.ts:54-56）、仅 http/https、5s 超时、4KB 截断、并发闸 4（dispatcher.ts:75）；测试 :256（body 摘要 + HMAC 断言）、:286（失败回写）。
- **manual**：入池 pending + mode=manual（:297-302，测试 :240）。
- **plugin 自定义**：PluginHost.getHandler（plugin-loader.ts:74-79,143-145）→ dispatcher :365-396：可注入事件同步执行受 3s 预算、产出经 60s 去重 + 防递归标记；不可注入 fire-and-forget；timeoutMs 竞速 + 异常静默不碰 ingest（测试 :543-654 全绿）。dispatcher 28 用例实跑全绿。
- **订阅（扩展点⑦）**：notifyEvent fire-and-forget + 吞错（plugin-loader.ts:380-400），样本 subscriber.mjs 由验收测试断言触发。
- **mod 管线**：mod = `hooks/hooks.json` 非空 modules（toolkit-scan.ts:118-119）；**register.tsx 不由 weave 执行**——mod 走 CC 原生安装（`claude plugin install` 两步 CLI + enabledPlugins，toolkit.ts:473-482），宿主自己加载 modules；**版本闸 2.1.287 唯一出处** = harness `CLAUDE_MIN_HOST_VERSION`（claude/resume.ts:7），enable 时闸（toolkit.ts:464-469），探不到版本降级 warning 放行（:360-376，与 ARCHITECTURE-DETAIL 口径一致）。
- **skills 解包 + checksum 账本**：claude 落 `.claude/skills/`（claude/assets.ts:124 单一事实源）；账本 `.weave/toolkit/<id>.json` 记启用时内容 sha256（toolkit.ts:57-60,259-261），禁用/卸载按 checksum 比对删——用户改过的文件保留（:541-562），存量读时自愈（:752-774）；测试 toolkit-toggle 三态全绿。

## 5. 测试实跑记录（2026-12-01）

```
plugin-loader.test.ts      19 tests ✓
plugin-installer.test.ts    8 tests ✓
market-roots.test.ts        8 tests ✓
toolkit-loader.test.ts      6 tests ✓
plugin-project-state.test.ts 6 tests ✓   （小计 47，全绿）
dispatcher.test.ts         28 tests ✓    （五型 handler 触发链）
```

## 6. 断点清单（1 个代码缺陷 + 6 处文档/体验债，无功能断裂）

| # | 类型 | 位置 | 现象 | 建议修法 |
|---|---|---|---|---|
| 1 | **代码缺陷（潜伏）** | `plugin-loader.ts:175-185`（loadRoot 浅扫） | **扫描根不滤文件条目 → 幽灵 rejected**：installer 把 `installed.json`/`sources.json` 写进 `<data>/plugins/`（plugin-installer.ts:52,243），与 loader 浅扫根是同一目录（`globalPluginRoot()` = `getPluginsDir()`，:26）；`loadRoot` 对 readdir 结果逐个 `loadOne` 不分文件/目录 → `readFile('installed.json/weave-plugin.json')` ENOENT → 生成 id=`installed.json` 的幽灵 rejected 条目进 `GET /hooks/plugins` 列表。活环境当前未中招（`<data>/plugins` 根不存在，从未经 REST 装过）——首次安装即触发 | `loadRoot` 改 `readdir(dir, {withFileTypes:true})` 过滤非目录项；补一例「根里混有 installed.json 不产幽灵条目」测试 |
| 2 | 代码缺口 | `plugin-installer.ts:231`（InstalledEntry） | 安装通道无内容校验：`/hooks/plugins` POST 装进 `<data>/plugins` 的包没有 checksum（源码注释自认「一期存在性占位」）；toolkit 解包侧的 checksum 账本不覆盖这条通道 | installed.json 已是账本形态，补 `checksum` 字段（sha256，install 时算）+ 装载时可选比对；或明示该通道只信任本地/git 源（改动最小） |
| 3 | 代码缺口 | `src/index.ts:273-281`（exportPlugin/searchPlugins 桶导出） | 库就位、面未接：导出/搜索函数无任何 HTTP 端点或 UI 消费——PLUGIN-SPEC:169 与 SKILL.md:153 承诺「导出经 dashboard/REST」对现网不成立 | 二选一：接面（hooks-admin 加 `GET /hooks/plugins/:id/export` + UI 按钮）或改文档口径（导出走市场导入链路 `POST /market`） |
| 4 | 文档漂移 | PLUGIN-SPEC.md:84,149 | timeoutMs 默认写「10s」，实际 `types.ts:182` default 5_000——与「唯一权威规范」自冲突，误导 AI 生成者的预算预期 | 改 5s |
| 5 | 文档漂移 | PLUGIN-SPEC.md:89 / SKILL.md:78 | 事件值域写死「九事件」，实际 `HARNESS_EVENT_UNION`（claude 17 ∪ codex 11）；按文档生成是子集仍能装载，但规范名滞后 | 改为指向 `HARNESS_EVENT_UNION` 词表（按 harness 声明），不手抄清单 |
| 6 | 文档漂移 | SKILL.md:141 / PLUGIN-SPEC.md:158 | 扫描位置写 `<configDir>/weave/plugins/`，实际 `<data>/plugins/`（差一级 `data\`）——人肉放置不被扫描 | 补 data 一级 |
| 7 | 文档漂移 | SKILL.md:141,153 | 「dashboard 插件区『安装』支持本地目录/git URL」「导出经 dashboard」：批 6 后安装输入框已撤、导出无 UI 入口 | 改口：安装走 MCP `install_plugin` / REST `POST /hooks/plugins`；导出口径同 #3 |
| 8 | 体验债 | `toolkit.ts:360-376`（mod 版本闸 warning 放行） | 宿主真低于 2.1.287 但 `claude --version` 探测失败时，mod 照常落盘而宿主不加载（静默不工作） | warning 前端可视化（`ToolkitToggleResult.warnings` 已带回，UI 未展示） |
| 9 | 体验债 | `plugin-loader.ts:283`（watchRoots debounceMs=1000） | 「改文件 ~1s 生效」仅对启动时已存在的根成立；新根挂不上 watcher，靠 rescan 兜底（测试 :574 固化）——文档表述无此限定 | 文档补一句边界说明，代码不用动 |

## 7. 与「年久失修」体感的对照

代码与测试层面运行链路维护状态良好（schema/loader/dispatcher 三层校验闭环、47+28 用例全绿、rejected 全链路可观测、活体验证通过）。「年久失修」的实感来源集中在**文档与入口层的滞后**：PLUGIN-SPEC 的 timeoutMs 默认值写错、事件清单过时、扫描路径差一级、SKILL.md 还在宣传已撤的 dashboard 安装输入框与不存在的导出入口——按文档走的人工/AI 流程会在「放错目录」「预期错预算」「找不到入口」三处撞墙；加上 #1 的幽灵条目缺陷在首次安装后就会显形。运行时本体没有断裂。
