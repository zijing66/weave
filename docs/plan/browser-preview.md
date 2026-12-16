# 实时画面预览（Browser / Desktop Preview）实施计划

> 2026-12-13 立项。目标：在 dashboard 里实时看到项目程序与桌面操作，效果等同于「A 机器的屏幕被嵌到 B 的 dashboard」，本机与跨机同一套协议。
> 已定裁决：**全部只读，不做任何键鼠注入**；**只做窗口级捕获，显示器整屏弃用**（不实用、不值一套维护）；统一二进制帧 + canvas，JPEG 先落地；资源归项目/实例，page 归会话。WebRTC 作为高帧率/全屏档的传输升级，局域网与公网同样适用。
> 2026-12-13 评估修订：WebRTC 默认保留，但必须带**自动回落**（本机 headless `getDisplayMedia` 实测不可用）；前端链路按状态机闭环；补 WS 基础设施、候选改写、非安全上下文、多观察者等断点。
> 2026-12-14 桌面采集定案：单一跨平台开源 SDK（scap）sidecar，三平台一份实现，不设采集降级链。
> 2026-12-14 代码面收尾：窗口选择器、computer-use 自动开预览、导航重捕获、链路自适应、非安全上下文均已落地；剩余为**活体验收**（4.7 / 5.5 / 6.5 / 7.10 / 9.3）——本机当前是断开的 RDP 会话，WGC 不出帧，需连接态复测。
> 2026-12-15 改版：预览收敛为**统一画面墙**（左栏「全局管理」卡片下方图标按钮入口、不绑项目/会话、目标现选、pane 式分屏最多 6 格）；前端去掉传输术语与多余选项；修复「等待首帧超时」（详见 `docs/DECISIONS.md` 2026-12-15）。

## 非目标

- 键鼠注入（浏览器页面与桌面都不做）。
- 浏览器外壳操作（地址栏、标签页、书签、历史、原生右键菜单）。
- 显示器整屏（display）采集——只做窗口级。
- RPG 画布内嵌。
- 音频、扩展加载、DevTools。

## 架构决定

- 统一 `ScreenSource`：`page`（浏览器页面）/ `window`（窗口），源与会话归属共用。传输选择唯一实现 = `transportFor(source, caps, settings)`。
- **默认传输：WebRTC 视频轨**（单向下行、只读）。硬件编码优先（NVENC/AMF/QSV/VideoToolbox/VAAPI），不可用则软编。**WebRTC 起不来（`getDisplayMedia` 失败、ICE 失败、首帧超时）必须自动回落 JPEG 并提示**，不允许空白。
- **浏览器源双传输、设置可切换**：`browserTransport = 'webrtc' | 'jpeg'`，默认 `webrtc`。WebRTC 走页面内 `getDisplayMedia` 捕获标签页（零转码）；回落或用户选 `jpeg` 时走 CDP screencast + WS 二进制帧。
- **桌面源 v1 只走 JPEG**（2026-12-14 收敛）：sidecar 内 JPEG 编码零额外依赖、三平台同一份；WebRTC 需要 sidecar 再挂 H.264 编码器（ffmpeg/openh264）+ daemon 侧 RTP 打包，留作后续升级，协议里的 `encoders` 字段已给它留位。
- 信令走 WS（`/screen/signal`、`/federation/screen/signal`）；ICE 只用 host candidate，**捕获浏览器关 mDNS 隐藏（`--disable-features=WebRtcHideLocalIpsWithMdns`）**；B 侧 daemon 把残余 mDNS 候选改写成 A 的虚拟网卡 IP（端口不变）；STUN 可选、TURN 留待 UDP 实测后再定。
- 前端主渲染器 `<video>`；canvas 只在浏览器源 `jpeg` 模式出现。
- 一个浏览器/捕获进程跟项目/实例，每个会话一个独立 context/page；关会话只关自己的。
- 入口：实例行「预览」（主）、项目卡角标、对话头部按钮；右栏与对话/终端同槽，`<lg` 全屏。
- 安全：前端只传 projectId/instanceId，端口由服务端解析；媒体直连 A 的虚拟网卡；并发上限与空闲回收。
- 分辨率/质量/帧率浏览器与桌面分开设置，全局默认 + 项目覆盖 + 会话临时，优先级后者高。

## 桌面采集层（定案 2026-12-14）

**唯一实现：内置 Rust 采集 sidecar（vendored `scap`，MIT），三平台同一份代码。**

- **采集方式是 WGC，不是注入钩子**：Windows 走 `Windows.Graphics.Capture`（与 OBS「窗口采集」自 Win10 1903 起同一 API；OBS「游戏采集」那套图形钩子是另一种——要注入目标进程、按 D3D/OpenGL/Vulkan 各写一遍、有反作弊面，v1 不引）。WGC 出进程、通用、遮挡与锁屏下照常出帧；代价是最小化/UWP 挂起窗口可能冻结、独占全屏可能失败，如实提示即可。macOS 走 `ScreenCaptureKit`，Linux 走 PipeWire·X11，对外是同一套窗口枚举 + 帧流接口；weave 不写 `EnumWindows` / `CGWindowList` / XComposite 代码，也不维护第二套采集器。
- sidecar 职责三合一：**窗口枚举与进程→窗口定位**（scap 枚举 + 平台 pid 反查：Windows `GetWindowThreadProcessId`、macOS `CGWindowListCopyWindowInfo`）、**采集**、**JPEG 编码**。server 只传语义参数（pid、宽度、帧率、质量），不碰平台 API。
- 编码用 `image` crate 的 JPEG 编码器（纯 Rust，无系统依赖、无 ffmpeg 动态库），宽度超上限才缩放。**编码器回落不是采集回落**——采集永远只有 scap 一条路。
- Linux 特殊：scap 的 Linux 目标是 xdg-desktop-portal ScreenCast，窗口由系统选择框挑、不按 pid 定位（`get_all_targets()` 在 Linux 返回空）⇒ 首次开流会弹系统选择框，之后由 portal 记忆；窗口消失检测同样交给采集流结束。
- 进程契约：daemon 拉起子进程，控制走 stdin JSON 行（选窗/改档/暂停/恢复/换输出），帧走 stdout 长度前缀二进制，stderr 收日志与失败原因；退出码即失败信号。
- 分发：见下节「分发与发布」。
- 失败策略：**不设采集降级链**（不写 gdigrab / PrintWindow / DWM 缩略图）。scap 起不来 = 能力探测置灰并给原因；进程中途崩 = 报 `failed` + stderr 尾，退避重试一次，仍失败如实说明。
- 平台门槛：Windows WGC 需 Win10 1803+；macOS `ScreenCaptureKit` 需 12.3+ 且要屏幕录制权限（TCC 绑定二进制签名身份，需签名/公证）；Linux X11 走 scap，Wayland 由能力探测判（通过才可用，不另写实现）。
- 被否方案：`gdigrab`（窗口级要自己算裁剪，取的是合成桌面，遮挡/锁屏下看到的不是窗口本身）、`PrintWindow`（慢、GPU 内容常黑）、`xcap`（窗口视频路径弱于 scap）、libobs（GPL + 体积大）、三平台各写原生（多套维护）。

### 分发与发布（Rust 产物怎么跟 npm 走）

**二进制是构建产物，物理打进伞包 tgz，不做 optionalDependencies、不做 postinstall 下载。**

- 原因：伞包 tgz 是唯一分发渠道且必须自包含（`npm -g <tgz>` 不解析 dependencies，esbuild 那种「平台包 + optionalDependencies」在这里会装空）；postinstall 下载又破坏离线/内网可用性。
- 目录：构建产物落 `packages/weave-server/bin/screen-capture/<platform>-<arch>/weave-screen[.exe]`，随伞包 `files` 一并打包；运行时按 `process.platform`/`process.arch` 解析。开发态回落到 `packages/screen-capture/target/release/`，都没有 = 能力探测报 `binary-missing` 并置灰。
- CI：三平台矩阵（windows-latest / macos-14 / ubuntu-22.04，含 arm64）`cargo build --release`，pack job 收齐全部产物再出 tgz；缺任一平台即发布失败。
- 签名：macOS 产物随伞包用同一 Developer ID 签名 + hardened runtime + 公证（TCC 权限也绑定该签名）；Windows 走 Authenticode（可选，SmartScreen 提示可接受）。
- 合规：scap 为 MIT，`packages/screen-capture/THIRD-PARTY-NOTICES.md` 收录许可证全文，随包分发；`Cargo.lock` 入库锁版本。
- 版本：sidecar 协议版本独立于 weave 版本并在握手里校验；不匹配即拒（升级包与二进制永远同批出）。

### sidecar 生命周期（参照 Runtime Host）

sidecar 是 daemon 的短命子进程，不是常驻守护：**随观察端按需拉起、随实例/空闲退出**，监督规则对齐 `RuntimeSupervisor` 的既有形态（握手、心跳、优雅停、空闲自退、崩溃重试、孤儿回收、致命日志落盘）。

- **拉起**：首个观察端 attach 时 spawn（一实例一 sidecar，多观察端共用；并发上限与浏览器采集共用同一份 `MAX_CAPTURES`）。**不 detached**——留在 daemon 的 Job Object / 进程组里，daemon 硬死时整组带走。
- **握手**：sidecar 首行输出 `{type:'ready', protocol, platform, encoders[]}`；协议版本不符或 2s 未就绪 → 杀掉并报 `failed`。窗口枚举走控制命令，不在启动参数里。
- **心跳**：2s 一拍 `{type:'tick', windowAlive}`；3 拍缺失判 `stalled`，5 拍判死并走崩溃路径。
- **帧背压**：帧率由目标 fps 节流；stdout 写阻塞时自然降速（管道缓冲即背压），观察端侧的丢旧帧由 daemon 的 ack 闸负责——sidecar 不做内存堆积。
- **空闲**：无观察端 5s 停采集、60s 自退（与浏览器采集同阈值）；再有人看由 daemon 重新拉起。
- **优雅停**：控制命令 `shutdown` → 停采集、刷尾帧、退出 0；实例停止/删除立即发，1s 不退再 kill。
- **崩溃**：非零退出或心跳判死 → 读 stderr 尾（环形 8KB）报 `failed`，退避 1s 重试一次，仍失败如实说明；**不做采集降级**。
- **daemon 重启**：sidecar 盯 stdin EOF——daemon 一死管道关闭即自退（不依赖 Job 是否生效）；daemon 启动扫 `cache/screen/*.json`（pid + instanceId + startedAt）补杀残留孤儿。
- **窗口消失**：sidecar 每 2s 拍里带 `windowAlive`，消失即报 `window-gone` 并退出 → 状态如实透出，观察端可重选窗口或失败；不自动换目标（Linux 无窗口枚举，消失以采集流结束体现）。重选入口 = 工具栏窗口选择器（`windows` 清单 + `select{windowId}` 定点，自动定位多命中时 `selected.candidates` 带其余候选）。
- **致命日志**：stdout/stderr 由 daemon 环形收集（诊断用）；sidecar 自身 fatal 另落 `cache/logs/screen-capture-<instanceId>.log`（对齐 Runtime Host 的 `runtime-host.log`）。
- **权限失败**：macOS TCC 拒绝走独立错误码 `permission-denied`，UI 引导去系统设置，不混进通用失败。

## 前端链路（必须闭环）

入口显隐与状态唯一派生 = `derivePreviewState(instance, caps, session)`，前端不各自拼判据。

状态机：

`idle → starting(5s) → negotiating(10s) → awaiting-first-frame(15s) → streaming → stalled(3s 无帧 / ICE disconnected 5s) → reconnecting(退避，≤3 次) → failed | closed`

- 每一步都有失败态与文案：实例已停（409）、地址不可达、捕获权限拒绝、ICE 失败、首帧超时、WS 断开。
- 浏览器源在 `negotiating / awaiting-first-frame` 失败 → **自动切 JPEG** + 提示；桌面源提示 UDP/权限并保留重试。
- `stalled` 保留最后一帧 + 状态条；`closed` 保留最后帧 + 「已停止」；重连成功回 `streaming`。
- X 只收起（停捕获、关 WS、按会话回收 page）；实例停止 = 停流但留最后帧。
- 切档/切传输：页面持有 PC/track，B 侧改不了 ⇒ 需要 B→A daemon→CDP 的控制通道（`applyConstraints` / `setParameters` / 重开 screencast）。
- 多观察者：一个 PC 对一个观看端，多端各开一个 PC；超过上限拒绝并说明。
- 无观察者时暂停 screencast（避免长时间空转与内存累积）。

## 阶段 1 · POC（已完成）

- [x] 1.1 `scripts/poc-browser-stream.mjs`：headless Edge、回环调试端口、临时 profile。
- [x] 1.2 页面级 CDP + `Page.startScreencast` + ack 背压。
- [x] 1.3 SSE 推帧 + canvas（`createImageBitmap` + `bitmaprenderer`）。
- [x] 1.4 playwright-cli attach 操作与截图验证。
- [x] 1.5 记录回环 e2e、静止帧数、后台帧率。
- [x] 1.6 验收：回环 e2e 1–6ms、静止零帧、操作即时可见。
- [x] 1.7 结论：达标，不启用 iframe 两套。

### POC 实测记录（2026-12-13）

- 回环段 e2e 中位数 1–6ms；**是同进程 server→client，不含采集/编码/网络**，真实跨机 e2e 阶段 3 补测。
- 静止页面 3 秒零帧（仅 JPEG 成立；WebRTC 静止仍按目标帧率编码）。
- 帧率不受 vsync 限制（90+），生产按 ack 背压与设置帧率收敛。
- CPU：30fps / 1280x800 / q60 下 4.30 核（`--disable-gpu`）/ 4.77 核（开 GPU），24 核机；验收「≤1.5 核」需按机器规格重定。
- 必须写进实现的坑：
  1. ack 的 `sessionId` 在 `params.sessionId`，取错 3 帧后停。
  2. 后台 page 不产帧，必须 `Emulation.setFocusEmulationEnabled(true)` + `Page.setWebLifecycleState('active')`，每 page 都要设。
  3. 取 target 排除 `edge://`；页面级 WS 比 browser 级 attach 稳定。
  4. `maxWidth` 是设备像素，2x 屏要乘 DPR 或按 `deviceWidth` 夹取。
  5. 长跑需回收：POC 空转 77 分钟后 node OOM，无观察者必须停流。
- 桌面源复用同一协议，只换采集器。

### 阶段 1.5 · 前置实测（阻塞默认值）

- [x] 1.5.1 探针实测（2026-12-14）：本机断开的 RDP 会话下 headless `getDisplayMedia` 报 `NotReadableError: Could not start video source`（根因 = OS 屏幕捕获，DXGI duplication 全适配器失败）；探针页面须落在 localhost 安全上下文（about:blank 无 `navigator.mediaDevices`）。连接态复测待补。
- [x] 1.5.2 不可用 ⇒ `effectiveTransport` 自动把默认传输落 JPEG，WebRTC 保留为可选；实测自动切换与失败原因透出。
- [x] 1.5.3 非安全上下文：`http://<LAN IP>` 下 `navigator.mediaDevices` 为 `undefined` ⇒ previewUrl 统一改写 127.0.0.1，或加 `--unsafely-treat-insecure-origin-as-secure`；自签 https 加 `--ignore-certificate-errors`。
- [ ] 1.5.4 真实跨机 e2e（A/B 两机 + 虚拟组网）测 mDNS 候选、防火墙、延迟。

## 阶段 2 · 登记、能力与设置 schema

- [x] 2.1 `LaunchEntry` 增 `previewUrl`（http/https，SSRF 校验）。
- [x] 2.2 能力探测：浏览器（Edge → Chrome → Chromium）、平台捕获、硬件编码器、UDP 可用性、`getDisplayMedia` 探针结果；`GET /preview/capabilities` 下发可用性与原因。
- [x] 2.3 设置 schema：浏览器/桌面各自的宽度上限（封顶 1920）、质量、帧率；浏览器 `browserTransport`（默认 `webrtc`）。
- [x] 2.4 设置落点：全局默认 + 项目覆盖 + 会话临时，优先级后者高；落 `.weave/preview.json`（`config.yaml` 会被 init 重写）。
- [x] 2.5 实例行下发预览可用态与置灰原因；远程实例/entry 走联邦 `launch.state` 下发面。
- [x] 2.6 验收：能力缺失置灰有原因；设置三层优先级生效。

## 阶段 3 · 服务端核心与传输

- [x] 3.1 `packages/weave-server/src/runtime/screen/`：源抽象、进程管理（启动参数、临时 profile、回环端口、崩溃重启、退出清理）。
- [x] 3.2 浏览器采集双路：headless 下 `getDisplayMedia` 捕获标签页（WebRTC 默认路，假 UI 自动接受）；CDP screencast 作为 `jpeg` 路。
- [x] 3.3 编码管道：浏览器源靠页面内编码（零转码）；桌面源编码在采集 sidecar 内完成（ffmpeg，硬编优先、软编回落，见「桌面采集层」）。
- [x] 3.4 WebRTC 实现（node-datachannel）与信令端点 `WS /screen/signal`：认证门内，SDP/ICE 交换；媒体直连。
- [x] 3.5 JPEG 通道：`WS /screen/ws`，二进制帧 + ack 背压 + 丢旧帧。
- [x] 3.6 设置映射：宽度（封顶 1920）/质量/帧率/传输模式。
- [x] 3.7 安全闸：端口归属、只连回环、并发上限、实例停止即断流、SSRF。
- [x] 3.8 WS 基础设施：upgrade 路由扩到 `/screen/*` 与 `/federation/screen/*`；`ws-frame` 收帧支持二进制、下行加 `writeBinary`；pinned-TLS 的 WS 客户端。
- [x] 3.9 验收：失败自动 JPEG；越权端口 403；设置生效；活体实测 JPEG 帧流与 WebRTC 失败原因透出。

## 阶段 4 · 前端视图

- [x] 4.1 `ScreenView.tsx`：`<video>`（muted、playsInline、自动播放，`play()` 失败给「点按播放」兜底，iOS 走 `webkitEnterFullscreen`）为主渲染器；浏览器源 `jpeg` 模式用 canvas（`ImageBitmap` + `bitmaprenderer`、帧保持），同一套外壳。
- [x] 4.2 只读渲染：无输入映射；WebRTC/桌面捕获自带光标，JPEG 无光标（如实说明）。
- [x] 4.3 右栏槽位复用：与对话/终端互斥，X 只收起；桌面任务视图内嵌右栏并带「全屏」切换（2026-12-14 用户裁决），`<lg` 与其他分类仍是全屏层。
- [x] 4.4 入口三处与置灰原因；项目卡角标；入口状态走 `derivePreviewState`。
- [x] 4.5 工具栏：JPEG 下分辨率/质量/帧率临时切换、浏览器源传输切换（WebRTC/JPEG）、降级提示；桌面源只有 JPEG（无切换）。
- [x] 4.6 状态机与超时 UI（见「前端链路」），任何一步失败都有明确出口。
- [ ] 4.7 验收：两条传输都能看、模式切换即时生效、槽位不打架、移动端可看、断流有状态不空白。（2026-12-14 活体已验 JPEG 出帧、档位即时生效、实例停止收 `closed` 不空白；WebRTC 与移动端待连接态）
- [x] 4.8 预览目标不再要求 launch 条目带 `previewUrl`（2026-12-14 用户裁决）：「项目下会话或终端拉起的带图形界面 / 带 web 服务的进程」即可。`GET /projects/:id/preview-targets` 现扫该项目活根进程（实例 os_pid + 活会话 pid）的进程树，按序发现 CDP 浏览器（附着原页面，不自起不导航）、可见窗口（sidecar 枚举）、本机 HTTP 服务（有本机浏览器时自起 headless 访问）；目标归 `ScreenTargetSpec`（`instance` / `pid:` / `cdp:` / `url:`），入口 = 启动菜单「预览本机进程」选择器 + 无可用实例时会话卡按钮 与 computer-use 类工具自动触发（有实例直开，没有走发现取首个 CDP）。

## 阶段 5 · 生命周期与多会话

- [x] 5.1 进程跟实例、page 跟会话、每会话独立 browser context。
- [x] 5.2 上限（每实例 page 数 / 全局进程数 / 每会话观察端数）与空闲回收。
- [x] 5.3 崩溃恢复、断线重连、实例停止后的最后画面与状态。
- [x] 5.4 页面导航：`Page.frameNavigated` 后重捕获、重注入；track ended 处理。
- [x] 5.5 验收：两会话独立 page 互不影响，关会话不杀进程（2026-12-14 活体：两实例并行各自出帧、关 A 的观察端 B 不受影响、关观察端实例照跑）。

## 阶段 6 · 跨机

- [x] 6.1 `WS /federation/screen/signal`：per-peer token 门 + 项目 scope 闸，B 只转发信令。
- [x] 6.2 媒体直连 A 的虚拟网卡（host candidate）；B 侧校验实例归属，A 侧只接受已配对 peer 的会话；B 侧 daemon 改写 mDNS 候选。
- [x] 6.3 跨机 JPEG 媒体面：`/federation/screen/ws` 拉流 + ack（WebRTC 失败时远程不能没有通道）。
- [x] 6.4 虚拟组网链路差时自动降档（宽度/帧率/码率），并显示当前档位。
- [ ] 6.5 验收：B 的 dashboard 看 A 的实例，记录虚拟组网延迟、帧率、CPU。

## 阶段 7 · 桌面源

- [x] 7.1 采集 sidecar 工程：`packages/screen-capture/`（Rust，vendored scap），stdin 控制 / stdout 帧协议、JPEG 编码、退出码与 stderr 失败面。
- [x] 7.2 窗口定位在 sidecar 内完成（会话进程树 pid 匹配 + 面积取最大）；平台 pid 反查归 `platform` 模块。
- [x] 7.3 采集后端即 scap 三平台实现（WGC / SCK / PipeWire·X11），weave 侧零平台代码；DPI 感知由 scap 负责。
- [x] 7.4 编码档位：宽度/帧率/质量映射（桌面与浏览器分开设置）。
- [x] 7.5 macOS 屏幕录制权限流程：sidecar 把 `CapturerBuildError::PermissionNotGranted` 映射成 `permission-denied` 错误码（UI 已引导去系统设置）。
- [x] 7.6 窗口选择器 UI：定位歧义、窗口消失后的重选入口。
- [x] 7.7 工具调用自动 attach：只对 computer-use 类工具开流，结束保留最后帧；普通 Bash 不开。
- [x] 7.8 生命周期落地（见「sidecar 生命周期」）：握手/心跳/空闲自退/stdin EOF/孤儿补杀/优雅停/崩溃重试/日志环形。
- [x] 7.9 分发：产物落 `bin/screen-capture/<platform>-<arch>/`、`pnpm build:screen` 构建拷贝、pack 按目标平台裁剪且缺产物即失败、许可证归档（MIT 全文）、运行时平台解析；CI 矩阵与签名/公证待补。
- [ ] 7.10 验收：三平台按能力表工作；定位歧义有选择器；锁屏/遮挡下窗口仍出帧；最小化/挂起窗口冻结如实提示；daemon 硬死后无残留 sidecar。

## 阶段 8 · 体验与自适应

- [x] 8.1 动态质量：有变化才推，静止不出帧（JPEG）；WebRTC 按码率自适应，JPEG 高负载丢旧帧。
- [x] 8.2 宽度优先于帧率，低于 1280 宽时提示文字可能不清。
- [x] 8.3 带宽/CPU 预估提示；链路差自动降档并显示档位，手动设置优先。
- [x] 8.4 错误态：无能力、权限拒绝、捕获失败、窗口消失、UDP 不可用，全部如实说明并降级。

## 阶段 9 · 打磨

- [x] 9.1 下载提示、Basic Auth 页说明（只读下认证框需在 A 侧完成；表单登录页只读下无法登录，能力边界要明说）。
- [x] 9.2 只读观察者、重连提示、传输降级提示。
- [ ] 9.3 全量验收清单过一遍。

## 阶段 10 · 文档与同步

- [x] 10.1 `docs/FEATURES.md`、`docs/ARCHITECTURE.md`、`docs/ARCHITECTURE-DETAIL.md`、`docs/DECISIONS.md`。
- [x] 10.2 `docs/CHANGELOG.md`、tips、AI 面审计（`audit-ai-prompt`）。
- [x] 10.3 两个 tsc + 测试全绿。

## 后续可选（不阻塞）

- 桌面输入回放（SendInput / xdotool / CGEvent）。
- Wayland portal。
- 音频通道。
- 浏览器源转码优化（避免 JPEG→视频二次编码）。

## 风险

- **headless `getDisplayMedia` 不可用**：Windows 上它是 OS 屏幕捕获裁剪，断开的 RDP/无桌面/服务会话必挂。一旦不成立只能走 Node 转码（ffmpeg），成本与分发重量上一个台阶。
- **虚拟组网上的 ICE**：浏览器只发 mDNS 候选、Windows 防火墙默认拦入站；跨 tailnet 很可能建连失败。必须做候选改写或引入 STUN/TURN。
- **Node 没有编码器**：node-datachannel/werift 都只打包已编码帧；桌面源编码因此放在 sidecar 内。v1 用纯 Rust JPEG（无系统依赖）；将来接 WebRTC 需在 sidecar 挂 H.264（硬编优先、软编回落，本机实测 30fps 软编约 4.3 核 / 24 核）。
- **sidecar 二进制分发是新工程面**：三平台矩阵预编译、伞包体积、macOS 签名/公证、Windows SmartScreen；不预编译就得要求用户装 Rust。
- WebRTC 需要编码器与 UDP 通道；虚拟组网链路差时码率受限。
- 虚拟组网若对 UDP 不友好（走中继/限速），WebRTC 会退化为 JPEG，需要如实提示。
- macOS TCC 屏幕录制权限绑定二进制签名身份，签名/路径一变权限失效；服务上下文弹不出授权框。
- Wayland 走 portal，能力探测可能判不可用；X11 依赖合成器支持。
- WGC 对最小化/UWP 挂起窗口可能不出帧；独占全屏可能失败。**断开的 RDP 会话里 WGC 完全不可用**（2026-12-14 实测：所有窗口的 `GraphicsCaptureItem.Size()` 都是 0×0，帧池创建报 E_INVALIDARG，显示器 DPI 查询也失败）——sidecar 提前判 0×0 并给「无显示输出」的说明。
- 窗口定位歧义（多窗口、无窗口进程、UWP/helper 进程）。
- 桌面流隐私敏感，窗口级优于全屏。

## 验收总表

| 项 | 目标 |
|---|---|
| 本机端到端延迟 | WebRTC <50ms；JPEG 降级 <100ms（需真实测量，POC 1–6ms 不含采集/编码） |
| 转码 CPU（浏览器源） | 720p30 软编 ≤25% 全机（本机实测 30fps 约 4.3 核 / 24 核） |
| 帧率 | 窗口档 30fps 可达 |
| 静止流量 | JPEG 0 帧；WebRTC 按目标帧率 |
| 分辨率 | 设置生效，宽度夹取到实际视口/窗口，DPR 正确 |
| 多会话 | 独立 page，互不影响 |
| 跨机 | 虚拟组网下可用，链路差自动降档并提示 |
| 能力缺失 | 置灰并说明原因，不摆空壳 |
| 桌面采集 | 单一 scap 实现；锁屏/遮挡下窗口仍出帧；最小化/挂起冻结如实提示 |
| 降级 | 采集层不降级（scap 失败即失败并说明）；编码无硬编自动软编；WebRTC 不可用自动 JPEG 且不空白 |
| 传输切换 | 设置默认 WebRTC，可切 JPEG，切换即时生效 |
| 状态机 | 每一步有失败态与超时，断流保留最后帧不空白 |
