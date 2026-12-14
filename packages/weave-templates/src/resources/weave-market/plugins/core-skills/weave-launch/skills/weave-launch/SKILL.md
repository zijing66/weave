---
name: weave-launch
description: 启动、复用或停止本项目的 dev server、构建 watch 等常驻进程时使用。即使用户只说「把项目跑起来」，也先查 weave 的启动条目与活实例，而不是在 shell 里另起一份。也可登记和维护启动条目；一次性测试或构建不需要此技能。Start, reuse or stop persistent project processes (dev server, build watch) via weave launch entries; also for registering and maintaining entries.
---

# weave 启动条目（launch entries）

先用 `weave env` 确认项目受管并取得 `daemon.url`，再请求 `/api/launch/state`。`managed:true` 仅表示项目已接入，不证明 daemon 在线。未受管、请求失败或认证被拒时说明原因，不擅自启动 daemon 或改用后台 shell。

按本次请求的服务、工作目录和启动命令匹配条目：

- 有匹配的 `running` 实例，直接复用并返回实例 ID；`starting` 表示已在启动，查状态而不重复运行。只有用户明确要并行实例才再 `run`。
- 匹配条目没有活实例，运行已有条目并核实结果。外部终端的 `launched` 仅表示已开窗，不代表进程仍活着；先核实，不盲目重启。
- 没有匹配条目，才按下文登记。启动失败时报告该实例的错误，不在后台另起相同命令。

**认证只用本项目令牌**：`Authorization: Bearer $TOKEN`，`$TOKEN` 读项目根 `.weave/token`（weave init 生成）。它只能操作本项目——daemon 按 token 反查项目，**不要**传 projectId、也不要换用其它令牌（本机令牌是全 dashboard 凭据，越权面大）。

## API 一览

```bash
# 条目 + 实例全景（条目列表、各自活实例、全量历史含退出码）——先读它再动手
curl -sk -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/launch/state"

# sandbox 能力探测（平台可用档 + 机器规格 totalMemoryBytes/logicalCores——定 strict 数值前先调它）
curl -sk -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/launch/sandbox-capabilities"

# 新增条目（name/command 必填；cwd 相对项目根；target=web|external；autostart 仅 web 生效；
# previewUrl 可选 http/https 绝对地址，填了实例行才出现实时预览；
# sandbox=strict 时带 sandboxLimits 数值——cpuRate 万分比占全机、memoryBytes 字节）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"dev server","command":"pnpm dev","cwd":".","target":"web","autostart":true,"sandbox":"strict","sandboxLimits":{"memoryBytes":2147483648,"cpuRate":2500}}' \
  "https://127.0.0.1:<port>/api/launch/entries"

# 修改（部分字段）/ 删除（有活实例 409）/ 运行 / 停止
curl -sk -X PUT  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" -d '{"command":"pnpm dev --port 3000"}' ".../api/launch/entries/<entryId>"
curl -sk -X DELETE -H "Authorization: Bearer $TOKEN" ".../api/launch/entries/<entryId>"
curl -sk -X POST -H "Authorization: Bearer $TOKEN" ".../api/launch/entries/<entryId>/run"
curl -sk -X POST -H "Authorization: Bearer $TOKEN" ".../api/launch/instances/<instanceId>/stop"
```

## 为项目生成启动条目（主要用途）

1. **先探查项目怎么起**：package.json `scripts`（dev/start/serve）、Makefile、README 的启动说明、既有脚本目录。
2. **一个职责一个条目**：dev server、watch 构建、本地服务各一条；name 用人话（`dev server`），command 原样可执行。
3. **默认 `target:"web"`**：跑在 weave Runtime Host 里，dashboard 可看可停；只有用户明确要外部终端窗口才用 `external`（不追踪退出、不能远程停止，autostart 无效）。
4. **`autostart:true` 慎用**：它让条目在 Runtime Host 就绪时自动启动，不是进程退出后的自动重启策略——只给用户明确要求自启的条目开。
5. **要看页面就填 `previewUrl`**：dev server 这类有固定本地地址的条目，填上它 dashboard 才能实时预览该实例的页面；不填则预览取实例窗口（桌面源）。
6. **sandbox 是资源限制不是安全隔离**（防失控不防恶意）。`strict` 档要给数值（`sandboxLimits`），**先调 `sandbox-capabilities` 看机器规格再定**（weave-launch MCP 走 `launch_sandbox_capabilities` 工具）：
   - `cpuRate` = 占**全机总容量**的万分比（2500 = 全部核的 25%，不是单核的 25%）；轻量 dev server 给 2500 左右，构建/批处理放宽到 5000+，常驻小服务可收到 1000。
   - `memoryBytes` = 每进程字节；node 系 dev server 1–2 GiB 起步，带构建链（webpack/turbopack）的给 4 GiB，纯静态服务 256 MiB 够。
   - 用户没提资源限制就用缺省（1 GiB / 25% 全机）——别自作主张收紧到会让进程被杀的程度。

## 运行与失败语义

- run 返回 `instanceId` 不代表进程已稳定运行；以 state 的 `live`/`history` 中 `running` 为准，`failed` 看 `errorMessage`。收到新实例还在 `starting` 时不要立刻重复 run。
- 同条目每次 run 都会新起一份并行实例，**不是**复用已运行实例；停止要按 instanceId 停。
- **退出码真相**：实例退出后 history 行带 exitCode，pane 里保留退出现场可查。
- 条目改坏了直接 PUT 修正；删除被 409 挡住时先 stop 活实例。

## 一句提醒

非 git 仓先 `weave init` 后 `git init` 的场景：`.weave/token` 是本机凭据，别把它提交进版本历史（weave init 已把 `.weave/` 登记进 `.git/info/exclude`，自行建仓时留意）。
