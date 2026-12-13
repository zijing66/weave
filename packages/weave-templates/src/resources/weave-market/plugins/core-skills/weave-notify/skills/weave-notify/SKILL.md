---
name: weave-notify
description: 发通知或带附件的邮件时使用——把消息推到企业微信/飞书/钉钉群、Server酱、PushPlus，或通过已配置的邮件通道发任意收件人（支持附件、HTML、抄送）。也用于测试某个通知通道是否可用。用户说「发邮件给…」「通知到群里」「测一下通知」即命中。Send outbound notifications or email with attachments (WeCom/Lark/DingTalk groups, ServerChan, PushPlus, or any recipient via a configured email channel); also tests channel availability.
---

# weave 外发通知（notify channels）

先用 `weave env` 确认项目受管并取得 `daemon.url`，读项目根 `.weave/token` 作 `Authorization: Bearer $TOKEN`。未受管或认证被拒时说明原因，不擅自改配置。

## 通道与发送

**通道凭据在 dashboard 设置页配置**。会话的权限边界（2026-12-13 裁决）：**发邮件 / 测试发送可以，改通道配置不行**——通道增删改只归 dashboard（superagent 项目除外）；内联 SMTP config 也只归 dashboard / superagent，普通项目会话必须走已配置通道的 `channelId`。

```bash
# 已配置的通道清单（脱敏：只有 id / kind / name / enabled）——发送前先挑 channelId
curl -sk -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/notify/channels"

# 测试某通道是否可用（发一条固定测试消息；平台拒收会如实报错）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/notify/channels/<channelId>/test"

# 通用邮件（必须走已配置的邮件通道 channelId）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"channelId":"<id>","to":"a@company.com;b@company.com","cc":"c@company.com","subject":"报告","body":"<p>正文 HTML</p>","html":true,"attachments":["C:/abs/path/report.pdf"]}' \
  "https://127.0.0.1:<port>/api/notify/email"
```

**语义与边界**：

- `result.ok=true` 才算发出——群机器人被限流或密钥错会返回平台业务码，如实转告不粉饰。
- **附件是 daemon 本机的绝对路径**；先确认文件已落盘再发，单次最多 20 个。
- 收件人可能受通道 `allowedToDomain` 白名单限制（防通知通道被拿去发任意邮件）；被拒时换收件人或请用户在设置页放宽白名单。
- 没有邮件通道时不要试图内联 SMTP 配置——普通项目会话会被 403 拒掉；请用户先在设置页「通知」段加一条邮件通道。
- MCP 装了 `weave-notify` 的话优先走工具（`notify_channels` / `notify_test` / `notify_send_email`），免手工 curl。
- 提醒扇出（会话空闲/待答）是独立机制：走的是设置页的订阅开关，不要和本 skill 的主动发送混用。

## 平台小知识

- 企微/飞书/钉钉群机器人都要先在群里添加（指引见设置页表单）；钉钉安全设置选「加签」时通道配置要填 secret。
- Server酱免费版每天 5 条，高频提醒会耗尽额度；邮件无额度限制，重要通知优先邮件。
