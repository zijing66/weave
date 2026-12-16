# 项目「启动进程」（launch entries）计划 · 定稿

> 2026-12-10 起草，2026-12-11 经四路评估（架构纪律 / 前端交互 / 沙箱实测 / 安全边界）修订定稿，待项目所有者最后确认后实施。五点用户裁决已并入：`.weave/launch.json` / harness=`process` 字面量 / 多实例并行可切换 / sandbox 全档同批 / 运行目标 web|external。会话侧 API 走项目自己的令牌、由内置 skill 教调用；内置 MCP 照旧只归 superagent、不外放。

## 1. 总览与边界

项目卡新增「启动进程」按钮，点开弹层 = 启动条目列表。每个条目 = 一条可运行的项目启动命令。三条操作路径并存：

| 路径 | 使用者 | 认证 |
|---|---|---|
| web 弹层 | 人 | dashboard 登录态（`/projects/:id/launch/*`） |
| HTTP API + 内置 skill | 各项目自己的 AI 会话 | 项目 `.weave/token`（`/launch/*`，仅本项目） |
| 内置 MCP 工具 | superagent 会话 | 照旧内建仓项目档 `.mcp.json`，配置层不外放（凭本机令牌跨项目是设计内行为，与 `/launch/*` 的「仅本项目」两套语义，skill 文档不混写） |

## 2. 数据面

**条目落点 = 项目档 `.weave/launch.json`（本机档案，默认不进 git）**：init 把整 `.weave/` 登记进 `.git/info/exclude`（2026-11-13 裁决），父目录被排除后无法 re-include——条目与 statusline.json 同档（本机运行偏好），token 同目录本就不该进版本历史；条目 command/env 常含机器本地路径，跨机共享走导出/复制。

```jsonc
{
  "version": 1,
  "entries": [
    {
      "id": "le-xxxx",
      "name": "dev server",
      "command": "pnpm dev",       // shell 字符串，spawn 按平台 shell 语义（用户/会话的意图表达，eval 面与宿主工具面同信任域）
      "cwd": ".",                  // 相对项目根；server 按 project.path containment 校验（拒绝对路径/.. 段/前缀闸）
      "env": {},                   // 合并顺序固定：条目 env 在前，server 注入的 WEAVE_* 恒覆盖（防伪造实例归属）
      "target": "web",             // web = Runtime Host PTY；external = 外部终端（TerminalBackend 拉起）
      "autostart": false,          // 仅对 target=web 生效；external 条目该开关在表单置灰并说明（防开窗轰炸）
      "sandbox": "none",           // none | light | strict（能力面探测决定实际可用档）
      "createdAt": "...", "updatedAt": "..."
    }
  ]
}
```

- 读写机制照 `statusline/manager.ts` 的「读档→合并→写回」；**temp+rename 原子写**；spawn 前重读档（AI 直改文件与 API 写 last-writer-wins，同信任域可接受，一致性以 DB 实例行 `launch_entry_id` 为准、孤儿实例如实呈现）。
- `weave init` 只在文件缺席时物化空档，绝不覆写（插件模板先例）。

**实例侧**：`agent_instances` 加可空列 `launch_entry_id`（migration）。

- harness 落 **`'process'` 字面量**——**不进 `HARNESS_NAMES` 注册表**（进了会催补 core 11 张 HARNESS_* 表（10 张 satisfies + HARNESS_SHELL_DISCARD_GRACE_MS 为 Record）+ driver 全套能力槽 + web 镜像表 + init 清扫/事件 adapter 连锁）。仓内先例 = 裸 shell 实例的 `harness='shell'`；字面量收口成常量，注释注明「非 harness 注册表成员，同 'shell' 先例」。
- `execution_mode` 用**既有枚举**：web = `'headless'`，external = `'interactive'`（不新造词）。
- external 实例新增状态 `'launched'`：须补进 `AGENT_INSTANCE_STATUSES` 词表 + 钉死 reconcile 豁免测试（非 headless 行天然不在 `listHeadless()` 对账集，不会被「Host 不再报」误判 failed）。external 不追踪退出、不进 metrics/WS 流、stop 置灰（daemon 无句柄——宿主拥有进程）。

## 3. API 面

**token 面（`/launch/*`）**——认证照 webhook「token 即凭证」模式（`isPublicRequest` 豁免段先例，**不是** hooks inbox 文件链；项目 token 首次走上 HTTP，无现成约定）：

- `Authorization: Bearer <project token>`，**只用头不收 query**（api-log 落盘记完整 URL）；header 名加进 api-log 脱敏清单（`x-weave-local` 先例）。
- `getByToken` 解析项目 + `safeEqual` 恒时比对；**projectId 只从 token 派生，绝不收 body/query 里的 projectId**。
- **绝不教 skill 改用本机令牌 `x-weave-local`**——那是全 dashboard 凭据（含 /mcp、shutdown、改密），越权面大一个量级。
- 归属校验：`/launch/instances/:instanceId/stop`、state 清单、删除 409 闸，都按实例行 projectId 与 token 项目比对，不匹配回 404（不泄露存在性）。
- 归档项目 token 回 409（删掉的项目不留长期起进程凭据）。
- ALS/caller-scope 不接（那是联邦 peer 切面，token caller 自带 projectId 作用域）。

| 端点 | 语义 |
|---|---|
| `GET /launch/entries` | 列条目 |
| `POST /launch/entries` | 新增 |
| `PUT /launch/entries/:id` | 修改 |
| `DELETE /launch/entries/:id` | 删除（有活实例 409） |
| `POST /launch/entries/:id/run` | 起进程，body 可覆盖 `{ target?, sandbox? }`；**markStarting 落库后才返回 instanceId**（防 optimistic 账接不上） |
| `POST /launch/instances/:instanceId/stop` | 杀进程（external 置灰） |
| `GET /launch/state` | 条目 + 各自实例清单（含最近退出实例行带 exitCode——「pane 保留退出现场」的数据源，daemon 落库行 exit_code 持久，不依赖 Host 60s reap 窗） |

**双门不写「转发」——共用执行核**（`startSessionInProject` 拆分先例）：条目 CRUD/run/stop 收口成一个 launch 执行核模块，token 路由与 `/projects/:id/launch/*`（dashboard 认证门内，照抄既有 401 语义）都调它；dashboard 扇顺手挂 `projectInScope`。

## 4. 状态机

**实例级**（web）：`created → starting → running → exited/failed`，复用现有链。

**条目级**（派生不落盘）：idle / starting / running(N) / failed。

- **瞬态兜底 = hook 层 optimistic 账**（不放弹层组件——弹层开关即重挂）：run 返回即本地插 `starting` 行，下一拍快照含它则被真行顶掉、不含（spawn 秒败）则超时兜底转 failed。镜像 session-status-store 的 overlay 先例。
- **`failed` 的输入** = POST run 同步失败（toast）+ `/launch/state` 回的失败实例行（`instance.error` 不在 SSE 帧上）。
- 同条目并行多实例（允许混合 target/sandbox 覆盖）；运行中再点 = 再起一个，不 409。

## 5. 前端交互（多实例切换）

- 弹层照搬 **ProjectList 终端按钮的 portal popover**（createPortal 到 body + menuPos + useBackPop）；「启动弹层 → 实例子列表 → 编辑弹窗 → ConfirmDialog」按挂载序入 back-pop 栈。
- 实例子列表 = **弹层内第二级视图**（进退模式，同 FilePicker），不做行内展开（w-72 摆不下 + <lg 稳）。
- 行内按钮**不做 hover 显现**（触屏不可达——§11 硬约束 2，`max-lg:opacity-100`）。
- **进入终端的接线 = ProjectList 既有 `onOpenWebTerminal` 回调链**（→ App `openOverlayPane`）：launch 实例无 sessionId 不能走 panel 面（会话终端专用、按 session 让位），必须走 **overlay 面**；直接 `openPane` 会「pane 开了 overlay 没开」用户看不见。
- **paneId 去重判据 = instanceId**：`openPane` 同实例已有 pane → 聚焦 + `{ok:false, reason:'duplicate'}`，调用方按 `r.ok || r.reason==='duplicate'` 算成功。三道既有闸要接：MAX_PANES=6（`tasks.paneLimit` toast 口径）、跨窗 `other-window` toast、移动端 FRAME_MAX_PANES_MOBILE=2。
- **pane 序号 = 该条目全部实例（含 exited）按 createdAt 升序的序号，渲染期派生不持久**：`PaneRecord` 加 `launchEntryId`，TerminalPanes 渲染标题时实时算 `条目名 · #rank`；store 已有「存量 pane 无此字段照显」兼容先例，旧账回落 label 原文。（持久计数会在退出/重开/删条目后撞号。）
- 点条目名 = 聚焦最近活实例 pane（`paneOfInstance` 现成）。
- **刷新通路（SSE 上没有 instance.exited 帧域——它只走 per-instance 终端 WS）**：挂既有 `registerInvalidator('sessions', refetchLaunchState)` 失效帧拉一次 state（零新 DataKey）；5s `agentInstances` 快照帧兜底对账。
- **快照帧 payload 加可空 `launchEntryId` 字段**（不扩 DataKey，SnapshotRefresher 指纹兼容，存量消费者无感）。
- 控件零新造：combobox（target/sandbox）、switch（autostart）、field-hint（平台可用性说明）、ConfirmDialog、env 行编辑照 `ConfigSetupSteps.tsx` ModelListEditor 行模式。

## 6. 三张共享 headless 查询面的过滤接入（替换「零新代码」）

launch 实例（headless、无 harnessSessionId）会漏进三处无关消费面，**每处补一行过滤**（`launch_entry_id IS NULL` / `harness != 'process'`）：

1. `startupEntriesOf` 占位会话卡：dev server 不得在任务列表冒充会话卡（快照 refresher 一处过滤同时解决）；
2. `liveHeadlessCounts` 项目卡终端角标：不无端 +N；
3. `liveGroupedSessions` Web 终端分组：不混进「假会话」分块。

## 7. 随 Runtime Host 启动（autostart）

- **独立封装 `startLaunchAutostart(...)`，dev-entry.ts 与 start.ts 两入口各一行同装**（SessionSweeper 防入口漂移先例）。
- 挂点不占 supervisor `onStatus`（**单槽 setter 后挂覆盖先挂**）——挂进 `connect()` 成功路径的既有钩子或独立回调；Host 每次重连触发正合幂等诉求，`manuallyStopped` 期间不重连不 sweep。
- sweep 内 per-entry **single-flight**（进程内 Map<entryId, Promise>）防 TOCTOU（与用户手点 run 并发）。
- autostart 仅 target=web；失败只落实例 failed 行，不重试不轰炸。
- **可见性治理（autostart = 本功能唯一新增提权形态：会话死后命令复活）**：弹层里 autostart 条目显著标识；sweep spawn 落带 origin 的实例行/事件（api-log origin 词表同哲学）。

## 8. MCP 与内置 skill

- **内置 MCP（superagent 专属）**：内建 MCP 服务加 `launch_*` 工具组（entries list/create/update/delete/run/stop/state）；转发凭据 = MCP ctx 的本机令牌走 `/projects/:id/launch/*` 面（**不走** `/launch/*`——项目 token 过不了 dashboard 门，401）；作用域 = 配置层不外放，维持现状。落 `weave-ai-context` 保鲜流程。
- **内置 skill（全项目通用）**：教各项目会话——用自己项目 `.weave/token`（`Authorization: Bearer` 头）调 `/launch/*`；为项目生成启动脚本条目（探查 package.json scripts / Makefile / 启动约定 → 产出条目 → API 落档）；run/stop/查状态范式与失败语义；一句提醒「非 git 仓先 init 后 git init 时 token 可能被提交」。
- 维护纪律照 `weave-plugin-creator`：内置仓 skill + marketplace.json + 内置树冒烟断言三处同步。

## 9. 沙箱（light + strict 同批；实现放 Host）

**统一库调研结论：node 生态不存在「单一依赖三平台一致」的现成库**（全 registry 核实；Electron/VS Code 内部也是各平台各写）。最接近的抽象 = 自写薄「统一 API + 平台后端」：`probe()` / `attach()`(strict) / `demote()`(light) 三动词。

**Windows 本机实测结论**（Job Object 全链跑通）：

- **koffi（FFI，prebuilt 零编译，MIT）+ 自写约 150 行 Job 封装**是正路；**不写 N-API 原生模块**（贵一个数量级零收益）；npm 上 `jobobject`/`win-job-object` 不存在，`win-nice` 等是 CLI 不宜引依赖。koffi 已知坑：Query+decode 组合有 segfault 案例，实现时 Query 可省。
- 内存硬限（PROCESS_MEMORY）与 CPU 硬限（HARD_CAP）均实测生效；KILL_ON_JOB_CLOSE 生效（进程树收口白拿）。
- **坑定案**：HARD_CAP flag = 0x4（0x2 是 WEIGHT_BASED 恒 err 87）；CpuRate 单位 = 万分之一、**语义 = 占全机总容量**（rate 300 = 3% = 24 核机 0.72 核），UI 按「相对全机的百分比/核数」设计并按 ProcessorCount 换算；**软限空闲时不节流，strict 必须 HARD_CAP**；PS `[ref]` struct 编组静默失败（生产走 FFI/C#，不用 PS 糊）。
- Runtime Host 由 `spawnOutsideJob`（WMI）拉起，本就在 Job 链外，无嵌套障碍。

**平台矩阵**：

| 档 | Windows (web/Host 内) | Windows (external) | Linux | macOS |
|---|---|---|---|---|
| light | **可行**：Job 只设 PriorityClass=BELOW_NORMAL + KILL_ON_CLOSE（与 strict 同一 koffi 基建，非降级） | 降级：daemon 无句柄，优先级只盖第一层，如实说明 | 可行：`nice` + `prlimit` RLIMIT_NPROC（**RLIMIT_AS 对 node 无效**——V8 虚拟内存预留撞限，只留 NPROC） | 弱：`nice`/`taskpolicy` 优先级降级非保证 |
| strict | **可行**：Job 内存硬限 + CPU HARD_CAP | **不可行**（daemon 无 spawn 点无句柄；包装 shim 破坏终端交互）置灰说明 | 有条件：`systemd-run --user --scope -p MemoryMax= -p CPUQuota=`，探测 systemd user 实例可用才给选；**别走裸 cgroupfs**（委托门槛高）；node 内存限唯一正路 = cgroup | **不可行**（无 root 无 CPU 配额机制）置灰说明 |

**落点 = Host（spawn 点），daemon 只传参数**：

- `InstanceSpawnPayload` 加可选 `sandbox?: { tier; memoryBytes?; cpuRate? }` → `supervisor.spawnInstance`（唯一入口）组装 → Host `instance.spawn` case 透传 → `InstanceManager.spawn` 拿 `pty.pid` 当场 assign（race 窗口毫秒级，assign 失败按 strict 降 light 如实降级，不加锁）。
- koffi 动态 import 放 `runtime/adapters/` 与 `windows-pty.ts` 并列——「原生模块只在 Host 进程加载、daemon 零接触」既有模式；koffi 装载失败两档一起降 none，能力面如实上报。
- external 链（TerminalBackend）恒 none/light 尽力，strict 不可行置灰。
- **语义诚实**：sandbox = 资源限制不是安全隔离，不防恶意代码只防资源失控——该句进 i18n 两语言与 strict 置灰说明。
- 能力探测收 server 单点（koffi 可载？systemd user 在？平台？），前端只渲染。

## 10. 实施批次（每批独立提交）

1. **批 1**：launch.json 读写（原子写）+ `launch_entry_id` migration + launch 执行核 + `/launch/*` token 路由（豁免段/恒时比对/归属校验/脱敏）+ `/projects/:id/launch/*` dashboard 面 + **web 臂 spawn**（复用 `spawnHeadlessInstance`）+ 快照帧 `launchEntryId` 字段 + **三处共享查询面过滤**。端到端可验收。
2. **批 1b**：external 臂（`'launched'` 词表 + reconcile 豁免测试 + TerminalBackend 接线）。
3. **批 2**：web 弹层（portal popover + 二级实例视图 + optimistic 账 hook + 失效帧接线 + back-pop 栈序）+ 编辑表单 + `startLaunchAutostart`（两入口同装 + single-flight + origin 日志）+ i18n + weave-tips 检查。
4. **批 3**：内置 MCP `launch_*` 工具（走 `/projects/:id/launch/*`）+ `weave-ai-context` 审计 + 内置 skill + marketplace.json + 冒烟断言。
5. **批 4**：sandbox——能力探测面 → Host 侧 koffi Job 封装（Windows strict+light）→ Linux systemd-run 包装 → macOS light → UI 说明文案。

## 11. 已裁决的开放点

- token 权限分层（白名单/只读）：**不做**——不可执行（会话可直改文件让 autostart 侧漏回执行权）；真实边界 = 「会话本来就有用户级执行权」，`/launch/*` 只是换调用面（结构化、可观测、可停止）；未来需要时正确切面是 spawn 时刻的条目级授权。
- strict 档禁密钥类 env 键：**不做**（过度设计，与「strict≠安全」的诚实文案矛盾）。
- external 条目 autostart：**定死置灰**（表单一处 vs 运行时特判）。
- launch.json git 可见性：**本机档案不入 git**（2026-11-13 exclude 裁决内自洽，statusline.json 先例）。
- CPU 配额 UI 语义：相对全机百分比，按 ProcessorCount 换算，不假装「单核百分比」。
