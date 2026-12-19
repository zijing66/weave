---
name: weave-user-guide
description: weave 使用手册——CLI 命令、daemon 与 dashboard、认证与 HTTPS、数据目录落点、资源三层与包形态、消息/提醒/阻塞问答、AI 助手与排障。要回答「weave 怎么用 / 装在哪 / 怎么配 / 出问题怎么查」时使用。Weave user manual: CLI commands, daemon/dashboard, auth and HTTPS, data layout, resource layers, messaging/reminders/questions, troubleshooting.
---

# weave 使用手册

weave 是 coding agent 的 harness：在项目里接线 hook，把 agent 会话事件采集进本机 daemon（SQLite），再用一个浏览器 dashboard 统一管理多项目、多会话、多 harness（Claude Code / Codex）。

## 数据目录

Windows `%APPDATA%\weave\`，macOS/Linux `~/.config/weave/`。三档：`data/` 实体数据随迁移、`local/` 本机身份不迁移、`cache/` 可弃不迁移：

| 路径 | 内容 |
|---|---|
| `data/weave.db` | SQLite（项目/会话/事件/序列/订阅） |
| `local/auth.json` | 密码 scrypt hash、会话签名密钥、本机令牌（0600，不进设置面） |
| `local/initial-password` | 首启随机密码，CLI 领取一次即删 |
| `local/push.json` | Web Push VAPID 密钥（0600） |
| `local/ai.json` | AI 助手的上游 API key（0600，只写不回显） |
| `data/market/<id>/` | 资源市场副本：内置仓 = `weave`，导入的市场各一份 |
| `local/certs/` | 局域网 HTTPS 自签证书 |
| `cache/hooks/promptbox/` | prompt 兜底队列（daemon 只写、会话侧消费） |

## CLI 命令

| 命令 | 作用 |
|---|---|
| `weave init` | 在项目里接线：选 harness、装 hooks、生成 CLAUDE.md 的 weave 块、装命令/agent 模板 |
| `weave uninstall` | 逆向拆除 init 的接线（用户文件只按合并规则回退，不删用户内容） |
| `weave scan` | 扫描/重发现项目，纳入 dashboard 管理 |
| `weave status` | 当前项目接线与 daemon 状态概览 |
| `weave daemon start \| stop \| status` | daemon 生命周期；`DAEMON_HOST` 决定客户端连哪（与监听绑定是两回事） |
| `weave dashboard` | 起 daemon + 打开浏览器 dashboard |
| `weave chpass <新密码>` | 改 dashboard 密码（只认本机令牌，改密即全签发会话失效） |
| `weave doctor` | 诊断本机与 weave server 的接线（hook 落位/认证/连通逐项查） |
| `weave env` | 环境自证（JSON）：当前目录是否 weave 托管项目、怎么连本机 daemon；未托管退出码 1 |

### agent 守门（环境自证）

要让 agent 去调 weave daemon（发消息、开终端、读会话）之前，先让它自证身在被托管项目里——不要盲试端口：

- 跑 `weave env`（或等价地 `test -f .weave/token`）：`managed` 为 false / 退出码非 0 就说明「当前不在 weave 托管项目里」，停下并如实说明，不要操作不属于自己的会话。
- `managed` 为 true 时输出里有 `projectRoot`、`daemon.url`、`tokenPath`，据此构造请求（本机令牌走 `x-weave-local`，令牌在 `auth.json`）。

## daemon 与 dashboard

- daemon 常驻后台，单 SQLite 单进程；`GET /health` 探活，SSE `GET /events` 是唯一事件流。
- dashboard 功能域：
  - **项目/会话**：活动序会话列表、事件链回放（工具调用/输出镜像）、终端窗口角标；
  - **指令池**：给会话注入指令（inject 下一拍 / manual 立即）；
  - **Hooks 规则**：插件规则的开关与命中记录；
  - **问答**：远程作答阻塞中的 AskUserQuestion / 权限确认（数字键序镜像进终端模态框）；
  - **消息**：向其他会话发 prompt（原生中继 → 终端兜底 → 队列三层自动降级）、序列编排；
  - **提醒订阅**：目标会话 idle / 回合结束 / 消息失败时通知（页面 toast + 浏览器通知 + Web Push 三通道，外加**外发通道**扇出——企微/飞书/钉钉群机器人、飞书/钉钉应用机器人、邮件，设置页「通知」段配置，每通道可按类型测试发送；通道选择按项目/会话级联，应用通道的目标群也在那里指定；AI 会话经 weave-notify MCP / skill 发通知、文件与卡片）；
  - **实时画面**：启动条目实例的窗口/页面只读预览——实例行、项目卡火箭角标、对话头部三处入口；条目填 `previewUrl` 走浏览器源（WebRTC 优先、失败自动 JPEG），否则截该实例窗口（JPEG）；断流保留最后一帧，设置页「实时预览」段调宽度/质量/帧率与传输，远程预览经联邦；
  - **AI 助手**：右下角浮层问答，走服务端代理（地址/模型在设置，key 落 `local/ai.json`）；
  - **资源市场 / 工具箱**：市场导入与内置包启用（见下）。

## 认证、监听与 HTTPS

- 凭据三种：密码登录（`weave_session` cookie 30 天）、本机令牌 `x-weave-local`（CLI 与 hook 免密，同机即管理员）、改密仅 CLI。
- 监听：**单端口 HTTPS**（HTTP 已下线），按 settings `server.bindHost` 绑定（默认 `0.0.0.0`，可收 `127.0.0.1`）；自签证书落 `local/certs`、自动重签。手机要系统通知必须走 HTTPS origin。
- 访问地址清单：`weave daemon status` 或设置页 `urls`，同源派生。

## 资源三层与包形态

- 三层互不越级：**市场副本层**（`data/market/<id>/` 导入/移除）→ **安装层**（装进项目/全局位）→ **启用层**（开关，关≠卸载）。
- 包形态（`weave.json` 的 `kind`）：`skill`（`skills/<名>/SKILL.md`）、`rule`（weave 规则包）、`mod`（hooks.json + Register API，宿主 ≥ 2.1.287）、`hook`（classic hooks）、`surface`（裸 commands/agents/skills 解包进项目）。
- 带 `.claude-plugin/plugin.json` 的 CC 包：启用 = Claude 全局安装 + 项目开关；注册键 `<名>@<市场>`（内置 = `@weave`）。
- 内置包：weave-user-guide（本手册）、weave-plugin-creator（插件开发指南）、weave-launch / weave-notify / weave-relay / weave-orchestration / weave-process-inject（启动条目、外发通知、跨会话投递、编排、进程注入）、八条通用工作法 skill、weave-pet-hatcher、md-lint（markdown 规则）、file-guard / mission-control（mod）。
- **默认用户级内置 skill**：升级或首次启动时 daemon 自动把 weave-relay / weave-launch / weave-notify / weave-process-inject / weave-user-guide 按各包 targets 装进 claude / codex / antigravity 的全局 skill 根（`~/.claude/skills/`、`~/.agents/skills/`、`~/.gemini/antigravity-cli/skills/`）；同版本不重装，升级才补缺/刷新副本，失败下次启动重试。其余内置包按需在资源管理启用。

## 排障速查

- **会话不出现**：`weave doctor` 逐项查；确认 hook 已随 `weave init` 落位、daemon 在跑（`weave daemon status`）。
- **dashboard 打不开/401**：密码在 `local/initial-password`（首启）或 `weave chpass` 重置；本机 curl 带 `x-weave-local`（令牌在 `local/auth.json`）。
- **手机收不到通知**：必须 HTTPS 访问（daemon 单端口 HTTPS）、浏览器通知权限、订阅一次 Web Push。
- **包启用了没生效**：mod 看宿主版本闸；CC 包看 `claude plugin list` 是否有 `<名>@weave`；规则类包首见默认停用，需在 Hooks 规则面再开。
- **消息发出去没动静**：目标会话可能 Held/Refused（发送侧判不了），看在途角标与 `stalled` 状态，可手动重发。
- **目标会话已停时投递**：同 harness 先恢复原会话（`open_terminal`，MCP 默认等就绪并返回 `ack`；REST 缺省立即返回、带 `{"wait": true}` 才等，超时 504），等 `ack` 为 `session-start` 或 `ListAgents` 出现目标后再走宿主原生通道；跨 harness / 跨机 / 原生通道不可用时才用 `send_message`（MCP / REST `POST /api/sessions/:id/messages`），它会先自动拉起并等就绪（SessionStart，最多 15s），失败拒发（502）。
