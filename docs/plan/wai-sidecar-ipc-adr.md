# ADR-X-01：Sidecar / 跨进程显式契约（2026-12-25）

## 背景

WAI 已能索引单语言内的符号与边，但同代码库跨进程/跨语言链路（如 Node ↔ Rust sidecar 的 JSON-RPC/NDJSON 方法调用、CLI 命令名、生成产物路径）没有静态边。直接按函数名跨语言猜调用链误报高；`runtime-evidence` 目前只是旁路治理事实，不写 `edges`、不参与 impact。

## 决策

1. **显式契约优先、静态默认只收显式声明**：跨语言/跨进程关系只能由显式契约声明驱动。契约以治理契约文件 `.weave/architecture/contracts/*.yaml` 的 `spec.kind: explicit-contract` 表达（`contractKind` = `jsonrpc-method | cli-command | ipc-method | path | generated-artifact`，`key` + `from`/`to` 符号选择器），必须 `status: approved`；索引发布后置 linker（`persistence/contract-linker.ts`）仅在契约两端符号的源码 span 内都检测到该 key 的显式字符串字面量时才写入边。
2. **证据分级**：显式契约边固定 `origin: 'inferred'`、`resolution_status: 'partially-resolved'`、`analysis_level: 'syntax'`、默认 `confidence: 0.8`（契约可显式覆盖 0..1），带契约文件/行与两端 key 行号 metadata；不写成 `resolved`，不伪造静态语义精度。无契约或 key 未在两端出现时零边；契约删除/变更时后置 pass 清理旧 `explicitContract` 推断边。
3. **运行时观测默认关闭**：运行时观测（OTel/关联 id）作为可选证据通道，默认不启用、不新增 collector/后台任务；未来若启用只能产出 `analysisLevel: 'runtime-evidence'` 的独立证据/边，不覆盖或提升静态/显式契约边，且需先经 `runtime_evidence` 提案/审批或显式开关；不进入静态默认依赖图/impact，除非调用方显式请求。
4. **不按名字猜边**：禁止从 `spawn` 字符串、函数同名、目录名推断跨语言调用；sidecar 进程生命周期与协议通道解析不自动生成边（X-2 原型不在本轮实现，确有需求再按本 ADR 接入）。

## 影响

- X-1 复用现有契约治理/审批与快照 edge/evidence 模型，不新增 schema 迁移；只新增契约 spec kind 与发布后置 linker。
- X-2 不增加默认运行时依赖与后台观测开销；跨进程可追溯性由显式契约提供基线，运行时观测保留为显式 opt-in 扩展点。
- 验收：有显式契约且两端出现 key 时产出 inferred 边；无契约/缺 key 时零跨语言 resolved 边；契约变化全量重建后旧边可清理。
