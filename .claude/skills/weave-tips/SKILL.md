---
name: weave-tips
description: weave dashboard 加载态 tips（「你知道吗」）的检查与补充手册。在 weave 仓做完任何用户可见的功能改动（新功能 / 快捷键 / 设置项 / 面板 / 入口增删改名）收尾时，都用本 skill 检查是否需要新增、修订或退役对应 tips；用户说「补个 tips / 更新 tips / tips 该加了 / 盘点 tips」时同样使用。功能删除、入口改名、快捷键变更也触发——存量 tips 可能已失真。纯内部重构、无用户可见面时不需要。
---

# weave tips 检查与补充

tips = dashboard 三处加载态轮换展示的功能小知识。数据单点在
`packages/weave-server/web/src/lib/tips.ts`（`TIPS` 平表，条目 = `{ key, surfaces }`），
文案在 `packages/weave-server/web/src/i18n/dict/tips.ts`（zh/en 成对）。
机制细节读 tips.ts 头注释即可，本 skill 只管「何时补、怎么补、怎么保质」。

## 面（surface）语义

| surface | 消费点 | 取条方式 |
|---|---|---|
| boot | BootSplash 启动页（最短曝光 2s） | pickTip 随机一条 |
| conv | 对话加载蒙版（SessionMessages） | pickTip 随机一条 |
| login | 登录页底部（6s 轮播） | nextTip 顺序圈转 |

一条通用 tip 用多面 surfaces（如 `['boot', 'login']`）同时进几个池；
boot/login 两个长曝光面共享全量适用池，conv 偏对话内操作细节。

## 何时动作（判定表）

| 功能改动 | 动作 |
|---|---|
| 新增用户可见功能（入口 / 快捷键 / 设置 / 面板） | 评估加一条：用户第一次见到它时，一句话能让他记住吗？值得就加 |
| 功能行为 / 入口 / 快捷键变更 | grep tips.ts 与 dict/tips.ts 里涉该功能的条目，失真即改 |
| 功能删除 | 对应 tips 退役：删 TIPS 行 + dict 两键；键号不回收复用 |
| 纯内部重构 / 无用户可见面 | 跳过，不硬凑 |

## 加一条（两处 + 验证）

1. `lib/tips.ts`：`TIPS` 表加 `{ key: 'tips.<surface>.<下一号>', surfaces: [...] }`——
   键号取该前缀现有最大号 +1，不插中间、不改既有号。
2. `dict/tips.ts`：`tipsZh` / `tipsEn` 各加同键一条（漏一边 = dict.test.ts 红）。
3. 验证（web 目录）：`npx tsc --noEmit`（key 拼错 / 漏译编译失败）+
   `npx vitest run src/i18n/__tests__/dict.test.ts`。

surfaces 选择：用户在什么场景下「闲着」会看到它——启动等待（boot）、
对话加载（conv）、登录等待（login）。通用功能至少给 boot + login。

## 文案纪律

- **只说功能，不说原理**（2026-12-01 裁决）：一句话答「这是什么、能干什么」；
  数据从哪读、宿主怎么回报等机制细节不写。
- **带前提的写明**：仅部分平台 / harness / 条件成立的，括注在句尾
  （如「（仅 Windows）」「（claude）」「（需 HTTPS）」）。
- **核实再写**：快捷键、限额、路径、触发符等事实从仓内代码 grep 核实，不凭记忆——
  tips 是写给用户的事实，错了比没有更糟。
- 长度：中文 15–40 字、一行读得完；en 对应一句。
- 与既有条目查重：同功能换说法不加条，改既有条目。

## 盘点模式（用户要求审查 tips 池）

逐条对照代码核实：功能仍在、文案仍准、无重复。输出三清单——
失真（改）/ 孤儿（功能已不在，删）/ 面池配比（各 surface 池大小与均衡度）。

## 收尾提交

tips 与它描述的功能同一笔提交，或紧跟其后单独一笔（注明 tip-only）——
滞后一版就会失真。
