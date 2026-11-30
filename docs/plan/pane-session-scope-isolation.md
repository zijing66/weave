# 弹出窗对话域按会话隔离（session scope）方案

## 目标

弹出窗（/pane-frame）里每个对话 pane 的状态**结构上互相独立**：一个 pane 的会话行被覆盖/重拉失败/帧丢失，不影响其他 pane。SSE 仍是唯一事件源（不新增 EventSource，不轮询），隔离发生在**分发与状态持有层**。

## 现状耦合点（为什么要改）

`session-status-store.tsx` 的 `SessionStatusProvider` 是单 store：`sessions`（Map）、`statuses`（派生）、`questions`、`overlay`、`rowPush`、`dispatches` 全部全局单份。弹出窗里所有 pane 共用它，干扰路径：

1. **主窗共享快照**（shared-account BroadcastChannel）——pane 端消费时整窗合并，刚改为 lastSeenAt 行级合并（73dceac0），但仍是「合并规则保证不盖」而非「结构上够不着」；
2. **patchRows / refresh 的批量语义**——一次失败/一次整拉牵连所有 pane 的行；
3. **overlay / rowPush 全局账**——按 sessionId 键控但生命周期共享。

主窗嵌入态对话（TasksPanel 直挂 SessionMessages）**不改**——主窗单窗内共享是合理的（同一份全局账、同一张列表）。

## 设计

### 1. 新增 `session-scope.tsx`（会话域 provider，pane 专用）

```tsx
interface SessionScopeValue {
  sessionRow: SessionRow | null;   // 本会话行（拉取 + push 补丁 + 帧补丁）
  status: SessionStatus | null;    // deriveSessionStatus 本地派生（同 session-status.ts 判据）
  question: PendingQuestionEntry | null; // 本会话待答条目
  modelCatalog: Record<string, ModelAliasTarget[]>;
  refreshRow: () => Promise<void>;  // 手动/回前台补拍入口
}
```

数据源（全部按 sessionId 过滤）：
- **首拉**：`api.listSessions(projectId)`（ConversationPane 已经在拉，行数据从丢弃改为复用；scope provider 挂在 ConversationPane 层）。
- **push 补丁**：订阅 `sessionLiveness` / `sessionInterrupt` / `terminalTopology` / `sessionEffort` / `webInstance` / `sessionQuestions`，各帧只取 `payload[sessionId]` 或过滤本会话条目。复用既有「先存后并」模式（本地 rowPush ref）。
- **帧驱动行补丁**：`subscribeHook(['event.ingested'])` 过滤 `f.sessionId === sessionId`，防抖 500ms 后 `api.listSessions(undefined, [sessionId])` 就地换行（patchRows 的单会话版）。dispatch.started/finished → 本地 overlay。
- **status 派生**：`deriveSessionStatus` 输入与全局完全同构（lastSeenAt / lastEventType / pidAlive / overlay / turnOpen / interruptedAt / harness / transcriptPresent），只是输入只有本会话。

### 2. 消费侧接线

- `ConversationPane`：包一层 `<SessionScopeProvider sessionId=... projectId=...>`；不再自拉 listSessions（provider 管），webInstance/pidAlive/sessionGone 从 scope 读。
- `SessionMessages`：新增读取缝——`pane === true` 时用 `useSessionScope()`（本会话域），否则用 `useSessionStatus()`（全局）。实现为一个内部 hook `useSessionStatusFor(sessionId, pane)`，返回 `{ sessionRow, status, questionEntry, modelCatalog, refreshRow }`，两条路径汇成同一形状；组件内 236 行处的解构与 275/608 等使用点改读该 hook。
- `use-conv-thread`：`statuses.get(sessionId)`（:675）改为从 props 传入 `status`（SessionMessages 已持有），删掉对全局 store 的依赖（use-conv-thread.ts:60）。这同时让主窗对话与状态总线的耦合少一处。

### 3. 共享快照边界调整

- pane 窗的 `SessionStatusProvider` 仍在（TasksPanel 不挂但 provider 树在 index/App 挂——需确认；若 pane 窗仍挂全局 provider，其会话域职责弱化为「共享快照消费 + dispatches/questions 对齐」，不再承担对话 pane 的状态）。
- **会话域不下发共享快照**：scope 的 sessionRow 只来自本窗 API 拉取与 push 帧，主窗广播对它不可见（结构上够不着）。`patchRows` / 共享快照合并逻辑（73dceac0 那段）保留给全局 store 自身，但对话 pane 不再经过它。

### 4. 不做的事（边界）

- 不新增 EventSource / 不轮询（CLAUDE.md §9 硬约束）。
- 主窗嵌入态对话不改路径。
- 服务端不改（全部前端分发层）。
- 不动 shared-account 的生产者协议。

## 改动文件清单

| 文件 | 动作 |
|---|---|
| `web/src/components/tasks/session-scope.tsx` | 新建：SessionScopeProvider + useSessionScope |
| `web/src/components/tasks/term-panes/ConversationPane.tsx` | 包 provider；行数据改从 scope 读 |
| `web/src/components/tasks/SessionMessages.tsx` | pane 路径切 scope（useSessionStatusFor 缝） |
| `web/src/components/tasks/use-conv-thread.ts` | status 改 props 传入，删 useSessionStatus 依赖 |
| `web/src/components/tasks/__tests__/session-scope.test.tsx`（或 .ts） | 新建：帧过滤 / 补丁合并 / status 派生用例 |

## 验证

- web tsc（web/ 下另跑）+ 既有 sse / tasks-window / row-push 测试全绿。
- 新测试：scope 对 push 帧只取本会话键；event.ingested 防抖补丁只打本会话行；sessionQuestions 过滤。
- 活体：双 pane 弹出窗，A 会话压着回合跑，B 会话收发消息，B 的「生成中/已执行」不因 A 的事件抖动；主窗共享快照广播期间 B 状态引用不变。

## 风险

- SessionMessages 体积大，使用点分散（275/467/509/608/2106/2209/2585…），切换缝要一次收拢，避免半新半旧两份真相。
- 全局 provider 在 pane 窗仍存在（index 挂载），需确认它的 refresh/订阅对 pane 窗是否还有意义，避免双份订阅同一帧（重复 setState 无害但浪费）——评审重点。

## 评审修订（2026-11-27，三路评审合并裁决）

1. SessionScopeValue 补 `settled: boolean` 与 `fetchError: string | null`；`sessionGone = settled && !fetchError && sessionRow == null`（区分「拉到了确实没有」与「没拉到」）。
2. `status` 类型统一 `SessionStatus | undefined`（对齐 `Map.get` 现状，消 null/undefined 缝）。
3. 行合并复用既有 `applyRowPush`（session-status-store 导出），不重写 interrupted「缺键=恢复」等判据；防抖只一个 timer，不抄 dirty/wantFull/FULL_REFRESH_MIN_MS 整套（「会话被删」由补丁拉不到行判 sessionGone）。
4. overlay 清除规则：本会话行补丁落地即清（同全局「API 数据已回、overlay 完成使命」）；`dispatch.started/finished` 只对 `f.sessionId === sessionId` 置/清。
5. scope 补单会话 subagents 账（Map<agentId, seenAt> + STALE_SUBAGENT_MS），数据源 = event.ingested 的 backgroundTasks/SubagentStop/spawnAgentId（照 store:418-462 收窄到本会话）。
6. `useSessionStatusFor` 双 hook 择值（两 hook 都调用再选，不条件调用 hooks）。接线收拢：SessionMessages 236 解构改缝；275 asking 走 scope.question（删 240-268 paneQuestionEntries 双份订阅）；509 存在性闸走 scope.sessionRow；613 refresh→refreshRow（内含 modelCatalog 刷新，useSessionControls 不改）；2106 ActivityButton 走 scope.status；473 行 projectId 冗余删除；467/2822 shuttle 候选保留走全局。
7. pane 窗全局 provider 保留不瘦（白名单：shuttle 数据源 + SessionChainPanel v1 继续走全局账，不塞进 scope——方案「不做的事」补充）。
8. provider 包在 ConversationPane caps 判空之外（caps loading 期间 scope 首拉照跑）；ConversationPane 的 listSessions 整体移入 scope，sessionGone/webInstance/pidAlive 改从 scope 读。
9. 首拉口径 `api.listSessions(undefined, [sessionId])`（与 patchRows 同形、载荷最小）。
10. 测试抽纯函数（帧过滤/补丁合并/防抖判定），文件 `__tests__/session-scope.test.ts`（web 组件不进测试）；mock 面只在纯函数覆盖不到时才需要。
11. modelCatalog 模块级缓存（session-scope 文件内一份 promise 缓存），防 N pane 打 N 份请求。
12. scope 订阅生命周期跟 pane（ConversationPane 卸载即全退订 + 清防抖 timer），不跟流（第 2 扇拖入流重连不影响 scope）。
