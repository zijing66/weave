---
name: weave-architecture
description: 架构工具配套技能——向用户面试式确认项目架构方向、边界与运行时事实，整理为 Runtime Evidence 提案或架构知识提案，并在项目作用域内通过 MCP/REST 完成提案与审批闭环（同一项目跨会话可信）。用户说「记录运行时证据 / 补充架构规则 / 确认架构方向 / runtime evidence 怎么填」或需要把观察到的运行行为沉淀进架构治理时使用。Interview the user about architecture direction, boundaries and runtime observations, then submit and decide Runtime Evidence or knowledge proposals within the project scope via MCP/REST.
---

# weave 架构采集（Runtime Evidence / 规则方向）

目标：让用户不用猜字段——你先从架构工具取上下文、用提问向用户确认事实，再提交**待审提案**，由用户在 dashboard 批准后生效。

## 前提与工具

- 项目已接入架构工具：MCP `weave-architecture`（`/mcp/architecture`）或 REST `/api/projects/<projectId>/architecture/*`。
- **先拿 projectId**：读项目根 `.weave/token`，调 `GET https://127.0.0.1:<port>/api/projects`（`Authorization: Bearer <项目令牌>`；端口取 `weave env` 的 `daemon.url`，本机自签证书可用 `curl -k`），在返回列表里按项目根路径匹配 `id`。不要猜项目 id，也不要自己起 daemon。
- **没装 MCP 时**：请用户在 dashboard 资源管理里为项目安装 `weave-architecture`（等价 `POST /api/projects/<projectId>/mcp/builtin`，body `{ "name": "weave-architecture" }`）；未装或 harness 无 MCP 面时直接走上述 REST，路径相同。
- **全部走项目作用域**：REST 读项目根 `.weave/token`，不要使用本机令牌；同一项目内的跨会话提案身份可信，不需要额外跨会话凭证。
- **提案与审批可闭环**：Runtime Evidence 用 `architecture_runtime_evidence_propose` 提交、`architecture_runtime_evidence_list` 查询、`architecture_runtime_evidence_decide` 审批/拒绝；架构知识提案用 `architecture_propose_change` 提交、`architecture_proposal_list`/`architecture_proposal_get` 读取与取 etag、`architecture_proposal_decide` 接受/拒绝/暂缓。REST 路径相同（`/api/projects/<projectId>/architecture/...`）。
- Runtime Evidence 通道默认关闭：写入/提案返回 `409 runtime-evidence-disabled` 或 `runtime-evidence-unauthorized` 时，如实告诉用户需在「功能设置 → 架构分析」启用，不要绕过。
- 索引未就绪返回 `409 index-not-ready` 时，提示用户先在架构面板或 CLI 建索引（不要自己起 daemon）。

## 工作流

1. **先取上下文**（只读）：`architecture_overview`、`architecture_get_module`、`architecture_change_context`、`architecture_evidence`、`architecture_dependencies`、`architecture_analyze_impact`。不要一次倾倒整图；只围绕用户当前话题取相关模块/文件/符号。
2. **面试式确认**：一次只问 1–2 个聚焦问题，先复述你的候选结论再请用户确认；覆盖当前话题涉及的：
   - 架构方向与职责边界（哪个模块该做什么、不该依赖什么）；
   - 运行时事实与细节规则（入口命令、配置来源、调用链、外部边界、部署/运行方式）。
   用户没确认的内容不要提交；不确定的标为「待确认」。
3. **整理提案**：把确认过的事实整理成字段完整的候选：
   - `subjectRef`：观察对象，如 `module:mod:core`、`src/server/app.ts`、`@scope/pkg`（优先用模块/文件/包，而不是空泛描述）。
   - `predicate`：常用 `runtime-observed`、`runtime-entrypoint`、`runtime-calls`、`runtime-config`、`runtime-boundary`；也可自定义短词。
   - `objectRef`：被指向的目标（模块/符号/依赖/外部服务），可空。
   - `location`：你在哪里观察到的：命令、日志路径、环境变量、URL，可空。
   - `confidence`：0–1（默认 0.8）；用户明确确认过的行为可高，推断出的低。
   - `rationale`：为什么值得记录 / 用户确认了什么（一句话）。
4. **提交前二次确认**：把候选以列表/JSON 预览给用户，明确说明「提交后会待审；可以现在由我在项目内批准，或留待你在 dashboard 审核」，得到同意后再提交。
5. **提交与审批闭环**：
   - 运行时证据：MCP 工具 `architecture_runtime_evidence_propose`（参数同上；没有 MCP 时走 `POST /api/projects/<projectId>/architecture/runtime-evidence/proposals`）。
   - 查询进度：`architecture_runtime_evidence_list` 或 `GET /api/projects/<projectId>/architecture/runtime-evidence/proposals?status=pending`。
   - 审批/拒绝：用户同意后调用 `architecture_runtime_evidence_decide`（`decision: approve|reject`），审批结果会写入 active snapshot 或落拒绝；不要伪造结果。
   - 架构方向/细节规则需要落进知识 YAML 时，用 `architecture_propose_change`（只建 `status:'proposed'`；需用户明确同意）；读取用 `architecture_proposal_list`/`architecture_proposal_get` 拿 `etag`，用户同意后调用 `architecture_proposal_decide`（`accept|reject|defer`）。不要直接改 `.weave/architecture/*.yaml`。
6. **收尾**：告诉用户已提交的 `proposalId`、是否已批准/拒绝/仍待审，以及已在 dashboard 生效的证据或知识；不要把未决定提案说成已生效。

## 示例提问

- 「我观察到 `module:mod:core` 在运行时会调用 `@scope/pkg` 读取配置；这是有意设计的依赖边界吗？确认后我会提交一条 `runtime-calls` 待审提案。」
- 「这个项目的对外入口是 `cmd:pnpm start` 还是其他命令？观察到后我会用 `runtime-entrypoint` 记录，并在 dashboard 等你批准。」

## 禁止事项

- 未经用户确认不审批；审批后如实回报状态，不修改已生效证据或直接改规则 YAML。
- 不臆造运行时观测；用户确认前不提交。
- 不把 Runtime Evidence 混入静态证据等级（它始终是 `source:'runtime'` / `analysis_level:'runtime-evidence'`）。
- 不因提案失败阻塞其他工作；遇到 `runtime-evidence-disabled` / `index-not-ready` 如实说明并停止该分支。
