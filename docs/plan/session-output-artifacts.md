# 会话输出产物识别与展示（定稿）

状态：已落地（2026-12-29）。

## 需求与裁决

- 自动识别会话中产出的文档资源，扩展名全局配置，默认 `md / docx / pdf`（其余按需在「功能设置」添加）。
- 会话右栏「输出产物」tab，与「会话活动」同构：按项目内 / 项目外分组；已失效历史默认折叠、不随列表加载，展开时懒查。
- 产物详情展示来源与历史时间线；支持打开文件夹与直接预览（md 渲染、pdf 内嵌、docx 走既有 Office 预览、其余下载）。
- 不做对话跳转（用户裁决 2026-12-29）。
- 保留期随 `events.retentionDays` 清理历史行与事件；在架产物只要会话存在就一直接可看（用户裁决 2026-12-29）。

## 识别（启发式，命中后按文件系统校验）

- 能力面：非槽面 `ArtifactsSurface.sessionArtifacts`，按 harness 落在 `weave-harness/src/<harness>/artifacts.ts`，公共转录扫描在 `shared/transcript-artifacts.ts`，server 不写 harness 格式。
  - claude：Write/Edit/MultiEdit/NotebookEdit 记 `write`；Bash 命令与 tool_result 文本抽路径记 `command`；assistant 文本抽路径记 `mention`。
  - codex：FileChange / patch 记 `write`；CommandExecution 记 `command`；AgentMessage 记 `mention`。
  - antigravity：写类工具参数路径记 `write`；命令与正文抽路径记 `command` / `mention`。
- 增量扫描：按转录字节 offset + 尾部残行游标；无水位时以当前文件尾为水位（不回扫既有历史），之后只扫新增行；扩展名变化保留水位不回扫；转录被重写/截断时水位重置到当前文件尾。
- 服务端校验：路径解析（cwd / workspace / 项目 / 上级目录）、扩展名白名单、存在性与大小/mtime；非 `write` 来源要求 mtime 不早于会话开始前 60s（过滤用户输入/旧文件）；`write` 但文件已不存在落为 `archived`。项目内外按会话 workspace root（worktree 优先）判定。

## 存储与查询

- 主库表（`db/schema.ts`）：
  - `session_artifacts`：会话级产物当前态，`status = active | archived`，`scope = project | external`，带 size/mtime/来源摘要/首末次时间。
  - `session_artifact_events`：created / modified / archived / restored 事件，signature 去重。
  - `session_artifact_state`：会话扫描游标与扩展名哈希。
- 列表只读当前态（按扩展名过滤，最多 500 条）；历史条数单独计数，历史行 `?history=1` 才查；详情按下钻加载最近 200 条事件。
- 刷新：读路径触发 single-flight 后台增量刷新（1.5s 节流），完成后经 SSE `sessionArtifacts` 推送；前端 `useSessionArtifacts` 走 TanStack Query + SSE 失效，事件写入按节流兜底失效。
- 清理：会话删除/自动清理级联删三表；`pruneExpired()` 按 `events.retentionDays` 每日清理过期事件与过期归档行，`active` 行保留；保存设置时 `resetPrune()`。

## API

- `GET /sessions/:id/artifacts`（可选 `?history=1`）
- `GET /sessions/:id/artifacts/:artifactId`（详情 + 事件时间线）
- `GET /sessions/:id/artifacts/:artifactId/file`（预览/下载，按会话归属校验）
- `POST /sessions/:id/artifacts/:artifactId/open-folder`（在文件管理器中显示）

## 设置与 UI

- `artifacts.extensions` 存 settings 表（`artifacts.config`），归一化：去点、小写、合法字符、去重、最多 30 个；空数组表示停用识别。
- 「功能设置」新增「输出产物」段（chip 增删）；`GlobalDirtySections` 同步纳入。
- 右栏新增「输出产物」tab 与数量徽标；详情页含预览 / 详情两页，详情展示大小、扩展名、首末次时间、状态、来源与历史时间线；移动端返回手势经 `mobileBackRef` 回到列表。
