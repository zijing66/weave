---
name: weave-process-inject
description: 需要给 agent 会话启动的进程统一补命令行参数或环境变量时使用（内置 Chromium/Playwright 的 CDP 端口注入）。用户说「给所有 chrome 加 CDP」「让 Playwright 的浏览器能被实时画面发现」「加一条进程注入规则」「改进程注入配置」即命中。Configure global process-injection rules applied to processes launched by agent sessions: append args or set env vars (built-in Chromium CDP rule), via weave daemon API or built-in MCP.
---

# weave 进程注入（process inject）

全局规则在进程被 agent 会话启动时生效：匹配可执行文件名与参数/环境变量，追加命令行参数或覆盖环境变量。内置规则 `builtin-cdp-chromium` 给带 `--remote-debugging-pipe` 且没有 `--remote-debugging-port` 的 Chromium 进程补 `--remote-debugging-port=0`，让实时画面能发现 Playwright 等工具启动的浏览器。

## 配置入口

- **内置 MCP `weave-process-inject`**（装了就用，优先于手工 curl）：`process_inject_get` / `process_inject_save` / `process_inject_add_rule` / `process_inject_update_rule` / `process_inject_delete_rule` / `process_inject_reset_builtins`。
- **REST**（普通项目会话可用）：先用 `weave env` 取得 `daemon.url`，读项目根 `.weave/token` 作 `Authorization: Bearer $TOKEN`。未受管或认证被拒时说明原因，不擅自改配置。

```bash
# 读取当前配置
curl -sk -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/process-inject"

# 整体保存（enabled 是总开关，rules 是完整规则列表）
curl -sk -X PUT -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"enabled":true,"rules":[{"id":"builtin-cdp-chromium","name":"Chromium / Playwright CDP","enabled":true,"match":{"command":"(chrome|msedge|chromium|chrome-headless-shell)","argsAll":["--remote-debugging-pipe"],"argsNone":["--remote-debugging-port"]},"inject":{"args":["--remote-debugging-port=0"]}}]}' \
  "https://127.0.0.1:<port>/api/process-inject"

# 恢复缺失的内置规则（不删用户规则）
curl -sk -X POST -H "Authorization: Bearer $TOKEN" "https://127.0.0.1:<port>/api/process-inject/reset-builtins"
```

## 规则形状

```json
{
  "id": "rule-id",
  "name": "规则名",
  "description": "可选说明",
  "enabled": true,
  "match": {
    "command": "可执行文件名 basename 的正则（大小写不敏感，如 (chrome|msedge|chromium)）",
    "argsAll": ["每个正则都必须在某个参数里命中"],
    "argsNone": ["任一正则命中任一参数即不匹配"],
    "env": { "KEY": "value 精确匹配当前环境变量" }
  },
  "inject": {
    "args": ["追加到命令行的参数"],
    "env": { "KEY": "覆盖写入的环境变量" }
  }
}
```

- `match` 各条件同时满足才命中；`command` 只比对可执行文件 basename（不含目录）。
- 注入参数**幂等**：`--flag=value` 已存在 `--flag` 或 `--flag=任意值` 时跳过；裸 `--flag` 已存在也跳过。环境变量直接覆盖。
- 改完配置立即写快照，**新启动的进程**生效；已在跑的进程不受影响，需要重启对应进程。
- 内置规则可禁用或改参数，但 `reset-builtins` 会补回缺失的内置规则；不需要时直接禁用即可。

## 覆盖范围

- 覆盖 weave Runtime Host 会话（agent 进程及其 Node 后代进程）和 launch 条目启动的进程；weave 直接 spawn 的 headless 实例在 spawn 前同步应用规则。
- 不覆盖外部终端窗口里手动启动的进程，也不覆盖非 Node 子进程链中未经过 Node `child_process` 的进程。
- 总开关 `enabled:false` 时所有规则都不生效。

## 纪律

- 修改前先读当前配置，保留不认识的用户规则，不要整表覆盖成只有自己那条。
- 不确定用户要匹配什么时先问清楚，或只新增一条独立规则并说明匹配条件。
- 规则里的正则必须合法；保存接口会归一化并校验，保存失败如实报错。
- 配置也可在 dashboard「全局管理」卡片的功能设置入口里可视化编辑（进程注入段；改动为草稿态，点击保存统一生效）。
