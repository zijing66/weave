---
name: weave-relay
description: 跨会话消息转发——仅当用户明确要求把内容转达/派活/回话给另一个会话时（如「转达给 #<会话 id>「<会话名>」」「让某会话做…」），才落到目标会话。先走宿主原生通道（claude 的 SendMessage、codex 的 send_message_to_thread），没有原生通道或目标跨 harness 时走 weave daemon 的 HTTP 投递。仅提到会话用于定位/上下文时不要投递。Cross-session message relay: deliver explicitly requested session messages via the host's native channel, falling back to weave daemon HTTP for cross-harness delivery; a #session mention alone is context, not a relay request.
---

# weave 会话转发

前提：本机 weave daemon 在跑（`weave env` 自证，`managed:false` 时停下如实说明）。投递语义：**送达 ≠ 已读**——API 返回 201 只说明已交给对方，目标可能还在忙或在队列里等。

## 通道选择（先原生后兜底）

1. **宿主原生优先**（免费、无审批、正文直达）：
   - claude：`SendMessage`，地址只认会话**名字**（重名时 `名字 [ref]`），id 不是地址；名字对不上先 `ListAgents` 核对。
   - codex：`send_message_to_thread`（`codex_tui` 命名空间，需用户批准），地址是 threadId（会话 id 即 thread id）；**prompt 上限 1000 字节**，超长先摘要再发。
   - **同 harness 一律走原生通道**：目标已停先恢复原会话，等就绪后再原生发；名字对不上按 weave 标题 / 启动时间 / 最近活跃度把会话行与 `ListAgents` 行对齐（刚恢复的会话就是列表里刚出现的那一行），对齐后再原生发——不要因为名字对不上就降级走 API。
2. **weave daemon HTTP**（仅跨 harness / 跨机 / 宿主原生通道确实不可用）：见下节。目标会话不活会**自动拉起**（在外部终端 resume）并等它就绪（SessionStart，最多 15s）后再投；拉起或等就绪失败即拒发并给原因。

## 派单/实施任务前的项目归属核验（不可跳过）

给另一个会话派实施 / 调研 / 验收任务前，先核对目标会话的项目归属；不能只看 ListAgents 显示名：

1. **目标仓库**：用 weave-projects 的 `list_projects` / `get_project` 按项目根路径匹配出 `targetProjectId`、`targetProjectPath`。
2. **目标会话**：用 weave-sessions 的 `get_session` / `list_sessions` 读 `projectId`、`projectName`、`projectPath`；需要显式断言时调 `verify_session_target { sessionId, expectedProjectId, expectedProjectPath }`，必须返回 `ok:true`。
3. **ListAgents 显示名只是宿主通讯地址，不是归属证据**；同名、相似名或无法唯一对齐到 weave 会话行 → 停下问用户，不猜、不越项目发。
4. **不一致 / 会话无项目 / 本项目下没有合适会话 → 不发送**：按目标 `projectId` 调 weave-projects `new_session { projectId, harness, title: 任务名 }` 新建，等就绪后再按通道发；同项目 + 同主题才可复用旧会话（已停先恢复）。跨项目误派零容忍。
5. **留痕**：派单台账写 `targetProjectId`、`targetProjectPath`、`targetSessionId`、`title`、核对时刻。

## 目标已停：先就绪再发（闭环）

- **同 harness 目标已停**：先恢复原会话——MCP `open_terminal` 默认等就绪并返回 `ack`（`session-start` = 真进了会话；`registry` = 仅进程/注册表活）；REST `POST /api/sessions/<id>/open-terminal` 缺省立即返回，要等就绪须带 `{"wait": true}`（返回 `ack`，超时 504）。等 `ack` 为 `session-start` 或 `ListAgents` 已出现目标后再走宿主原生通道。
- **宿主原生 `SendMessage` 不走 weave 的等待**：不要 `open_terminal` 后立刻原生发——先确认 `ack` 为 `session-start`，或 `ListAgents` 已出现目标，再发；否则会撞 `No agent named …`。
- **API 兜底路径**（跨 harness / 跨机 / 原生通道不可用时）：`send_message`（MCP `weave-sessions` 的 `send_message` 或 `POST /api/sessions/<id>/messages`）内部先拉起并等 SessionStart，最多 15s，等不到/起不来即拒发（502 + 原因），不需要自己先 `open_terminal`。

## daemon HTTP 投递

```bash
# 1. 找目标会话 id（同时看 projectId/projectPath 核对归属；harness 字段告诉你要不要走跨 harness 兜底）
curl -sk -H "x-weave-local: $TOKEN" "https://127.0.0.1:<port>/api/sessions" | jq -r '.sessions[] | "\(.sessionId)\t\(.harness)\t\(.projectId)\t\(.projectPath)\t\(.effectiveTitle // .title)"'

# 2. 投递（text 上限 200k 字符，长文不用摘要）
curl -sk -X POST -H "x-weave-local: $TOKEN" -H "content-type: application/json" \
  -d '{"text":"...","fromKind":"session"}' \
  "https://127.0.0.1:<port>/api/sessions/<sessionId>/messages"
```

- `<port>` 与连接自证：`weave env` 的 `daemon.url`（形如 `https://<host>:<port>/`，path 换成 `/api/sessions`）。
- `$TOKEN`：本机令牌，读 weave 数据目录 `local/auth.json` 的 `localToken` 键（Windows `%APPDATA%\weave\local\auth.json`，macOS/Linux `~/.config/weave/local/auth.json`）。**令牌不进转录、不回显、不写进任何会落盘的文件**。
- 跨机：sessionId 用 `peer:<peerName>/<sessionId>` 形（对端名见 dashboard 联邦设置），weave 负责转发。
- 确认送达：`GET /api/sessions/<id>/messages/<messageId>/status`，`acked:true` 才算对方接了。
- 排队被拒（快速连发会 429/409）：等目标会话下一拍再试，不要循环重试。

## 收到 `#<会话 id>「<会话名>」` 标注时：先判要不要转发

`#<会话 id>「<会话名>」` 首先是会话引用/上下文标识（id 是标识，名字是 weave 标题、仅供人读），**不是自动投递指令**：

- **仅当用户明确要求转发时投递**（如「转达给 #…」「告诉 / 通知 / 发给 #…」「让 #… 做 / 回复」「回 #…」）：把对应正文原样转达给该会话（通道按上面选）。多枚标注连排且明确要求转发就逐枚转达；正文里有给不同会话的段落就各转各的，别拼成一条。
- **仅提及会话作为上下文/定位对象时，不要投递**（如「打开 #… 页面白屏」「查一下 #… 的日志」「#… 这个会话有问题」）：在当前会话处理或排查，标注只用来指明对象。
- **意图不明确时**：按上下文处理或先向用户确认，不自动投递。
