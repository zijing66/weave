---
name: weave-launch
description: 项目启动条目管理——把项目的启动命令（dev server / 构建 / 守护脚本）登记成可反复运行的 launch 条目，并运行/停止/查状态。用户要「把启动命令登记下来」「帮我起 dev server」「管理启动项」或需要以项目身份起一个长驻进程时使用。凭项目自己的 .weave/token 调 weave daemon 的 /launch API，只能操作本项目。
---

# weave 启动条目（launch entries）

前提：本机 weave daemon 在跑（`weave env` 自证，`managed:false` 时停下如实说明）。连接自证同 `weave env` 的 `daemon.url`（形如 `https://<host>:<port>/`，path 换成 `/api/launch/...`）。

**认证只用本项目令牌**：`Authorization: Bearer $TOKEN`，`$TOKEN` 读项目根 `.weave/token`（weave init 生成）。它只能操作本项目——daemon 按 token 反查项目，**不要**传 projectId、也不要换用其它令牌（本机令牌是全 dashboard 凭据，越权面大）。

## API 一览

```bash
# 条目 + 实例全景（条目列表、各自活实例、全量历史含退出码）——先读它再动手
curl -sk -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/launch/state"

# 新增条目（name/command 必填；cwd 相对项目根；target=web|external；autostart 仅 web 生效）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"name":"dev server","command":"pnpm dev","cwd":".","target":"web","autostart":true}' \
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
4. **`autostart:true` 慎用**：它让条目随 Runtime Host 自动拉起（会话死后命令复活）——只给用户明确要求常驻的条目开。
5. **sandbox 字段是资源限制不是安全隔离**（防失控不防恶意），能力探测没到位前保持默认 `none`。

## 运行与失败语义

- run 返回 200 只说明实例已排队（回 `instanceId`）；**真话在 state 里**——run 后再拉一次 state 看 `live`/`history` 的 status：`running` 才算起来了，`failed` 带 errorMessage。
- 同条目可并行多实例（再点 run 就是再起一个，不 409）；停止要按 instanceId 停。
- **退出码真相**：实例退出后 history 行带 exitCode，pane 里保留退出现场可查。
- 条目改坏了直接 PUT 修正；删除被 409 挡住时先 stop 活实例。

## 一句提醒

非 git 仓先 `weave init` 后 `git init` 的场景：`.weave/token` 是本机凭据，别把它提交进版本历史（weave init 已把 `.weave/` 登记进 `.git/info/exclude`，自行建仓时留意）。
