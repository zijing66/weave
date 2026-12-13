---
name: weave-notify
description: 把结果或通知推送到企业微信/飞书/钉钉群、飞书/钉钉应用机器人或邮件时使用——文本/Markdown/图片/文件/链接/卡片，发任意内容（区别于 daemon 自动发的固定提醒）。也用于测试通道可用性。用户说「发到群里」「通知到…」「发邮件给…」「测一下通知」即命中。Send your own results through outbound channels (WeCom/Lark/DingTalk groups, Lark/DingTalk app bots, email) as text/markdown/image/file/link/card; also tests channel availability.
---

# weave 外发通知（notify channels）

先用 `weave env` 确认项目受管并取得 `daemon.url`，读项目根 `.weave/token` 作 `Authorization: Bearer $TOKEN`。未受管或认证被拒时说明原因，不擅自改配置。

## 权限边界（先读再发）

**你只能「发」，不能「改」**：通道增删改、类型开关、通道选择（全局/项目/会话）与目标群只归 dashboard 设置页与 superagent 项目；普通项目会话被拒（403）时请用户去配置，不要重试。

## 发送（`POST /notify/send`）

```bash
# 可用通道（相对你所在会话的级联选择解析；types = 该通道放行的类型，target = 应用通道的目标群）
curl -sk -H "Authorization: Bearer $TOKEN" \
  "https://127.0.0.1:<port>/api/notify/available?sessionId=<你的会话id>"

# 各平台支持哪些类型、大小上限
curl -sk -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/notify/capabilities"

# 发送：不带 channelId = 按会话/项目选择广播；带 channelId = 只发那一条
curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"sessionId":"<你的会话id>","type":"markdown","title":"构建报告","content":"## 结果\n…"}' \
  "https://127.0.0.1:<port>/api/notify/send"

# 文件/图片（daemon 本机绝对路径；企微 file ≤20MB、image ≤2MB 且 JPG/PNG）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"sessionId":"<你的会话id>","channelId":"<id>","type":"file","title":"报告","content":"详见附件","attachments":["C:/abs/path/report.pdf"]}' \
  "https://127.0.0.1:<port>/api/notify/send"

# 卡片（标题 + 正文 + 键值行 + 跳转按钮）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"sessionId":"<你的会话id>","type":"card","title":"构建失败","content":"项目 weave · 分支 main","fields":[{"key":"失败任务","value":"typecheck"}],"buttons":[{"title":"查看日志","url":"https://…"}]}' \
  "https://127.0.0.1:<port>/api/notify/send"
```

**纪律**：

- 先 `notify/available` 看清「我能用哪些通道、能发什么类型」再发，不按 kind 猜；403 = 通道不在本会话/项目的选择范围或类型被关，如实转告并指路设置页。
- `result.ok=true` 才算发出——群机器人限流/密钥错会回平台业务码，如实报错不粉饰。
- 附件先落盘再发（daemon 本机绝对路径），单次最多 20 个。
- 邮件也可以走老面 `POST /notify/email`（channelId 必带，支持 HTML/CC/BCC）。
- MCP 装了 `weave-notify` 的话优先走工具（`notify_channels` / `notify_send` / `notify_test` / `notify_capabilities`），免手工 curl；`notify_channel_save` / `notify_scope_*` 是 superagent 专属控制工具，普通会话不必尝试。
- daemon 自动发的**固定提醒**（空闲/待答/投递失败）是另一条链路——它走订阅与通道选择，与本 skill 的主动发送共用通道面但内容不是你写的，不要混为一谈。

## 平台小知识

- 企微/飞书/钉钉群机器人都要先在群里添加（指引见设置页表单）；钉钉安全设置选「加签」时通道配置要填 secret。
- 飞书/钉钉**自定义机器人**不支持文件；要发文件用企微（file ≤20MB）、邮件附件或飞书/钉钉**应用机器人**（凭据在设置页，目标群由项目/会话指定，`available` 里能看到解析后的 target）。
- 卡片在企微/飞书/钉钉/邮件都支持；按钮最多 6 个，正文尽量一句话。
- 邮件无额度限制，重要通知优先邮件。
