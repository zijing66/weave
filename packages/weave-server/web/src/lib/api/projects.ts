/** 项目域：项目行、harness 接入面、健康检查、终端目标与 pane、项目文件数据面。 */

import type { Harness } from '@weavecode/core/harness';
import type { SessionCardTiming } from '@weavecode/harness';
import { apiFetch, API_BASE, errorText } from './client';
import { markUnauthorized } from '../auth';
import type { AssetEntry } from './assets';

/**
 * 项目已接入的一个 harness（服务端由 init 选择结果派生）——项目卡标签与新建会话
 * 的 harness 选项同源。
 */
export interface ProjectHarness {
  id: Harness;
  /** true = 能新建会话（有 resume 槽裸 bin、且宿主版本过闸）；false 的行仍列出但置灰。 */
  canStartSession: boolean;
  /** 探到的宿主版本（只有设了版本闸的 harness 才带；探不到 = null）。 */
  version?: string | null;
  /** resume 槽的版本下限（置灰行据此说明原因）。 */
  minVersion?: string;
  /** true = 项目无 init 落档、行来自服务端回落默认（可起会话，但不是「已接入」事实）。 */
  inferred?: boolean;
  /** 新会话卡片何时出现（resume 槽的声明；不带 = 起手即有身份）。`first-turn` =
   *  首个回合才拿到会话身份——新建后先以启动条目（未建档实例）的身份进列表。 */
  cardAt?: SessionCardTiming;
}

export interface ProjectRow {
  id: number;
  path: string;
  name: string;
  token: string;
  source: string;
  registeredAt: string;
  lastSeenAt: string | null;
  meta: string | null;
  /** 归档时间（null/undefined = 活跃项目）。 */
  archivedAt?: string | null;
  /** 内建仓库标记（RPG 角色仓）：过滤只在渲染层（ProjectList / # 选择器）。 */
  hidden?: boolean;
  /** 超级代理项目（上帝 = coordinator）：置顶常驻、禁归档，功能随 weave 版本更新。 */
  superagent?: boolean;
  /** 已接入的 harness（init 选择结果）；缺省 = 服务端未带（旧响应）。 */
  harnesses?: ProjectHarness[];
}

/** mirror of daemon/move.ts — 保持同步。 */
export interface MoveProgress {
  phase: 'measure' | 'copy' | 'finalize';
  ratio: number;
  etaSeconds: number | null;
}

/** mirror of daemon/move.ts — 保持同步。 */
export interface MoveStatus {
  running: boolean;
  projectId: number | null;
  projectName: string | null;
  fromPath: string | null;
  toPath: string | null;
  progress: MoveProgress | null;
  lastError: string | null;
  done: boolean;
  initError: string | null;
}

/** 会话终端可附加目标（一个窗口内的一个 tab，按最近活跃排序；id 格式归各终端）。 */
export interface TerminalTarget {
  /** 不透明 id（回传给 openSessionTerminal）。 */
  id: string;
  windowId: number;
  tabId: number;
  /** 聚焦 pane 的标题；null → 前端回落窗口/Tab 号文案。 */
  title: string | null;
  /** cwd 命中该项目的 pane 数 / 该 tab 总 pane 数。 */
  matchCount: number;
  paneCount: number;
  active: boolean;
  /** 这个可见屏幕已长满（pane 数到服务端上限）：不可选，只能新开终端。 */
  full: boolean;
  /** 这张卡片上属于本项目的 pane（可关）；缺省 = 该后端关不了远程 pane。 */
  paneIds?: string[];
  /** 聚焦 pane 的 cwd（opt-in 全量清单里识别别的项目用）。 */
  cwd?: string | null;
}

/** 项目名下可关的一个终端 pane（关终端多选弹窗的一张卡）；id 不透明，回传给
 *  `closeProjectTerminal`。 */
export interface TerminalPane {
  id: string;
  /** pane 标题（claude 的 OSC 标题 ≈ 会话名）；null → 前端回落「未命名 pane」。 */
  title: string | null;
  /** pane 工作目录；null = 取不到（理论上不该进列表——命中判据就是 cwd）。 */
  cwd: string | null;
}

/** headless Agent 实例行（B4 终端视图入口；mirror of server 的 agent_instances）。 */
export interface AgentInstanceRow {
  id: string;
  harness: string;
  status: string;
  /** 绑定的会话 id（hook 事件归因首绑即定）；null = 尚未产生会话。 */
  harnessSessionId: string | null;
  workingDirectory: string;
  command: string;
  createdAt: string;
  startedAt: string | null;
  exitedAt: string | null;
  exitCode: number | null;
  errorMessage: string | null;
}

/** 会话所在的**可见屏幕**（终端里的一块屏 = wezterm 一个 tab）：会话列表按它分块。
 *  id 不透明（只作分组键），窗口/Tab 号供块头文案。mirror of server 的 SessionTerminal。 */
export interface SessionTerminal {
  id: string;
  windowId: number;
  tabId: number;
  /** 所在窗口的 tab 数（>1 时块头才标 Tab 号）。 */
  tabsInWindow: number;
  /** 多 wezterm 实例并存时的实例序号（1 起）；单实例缺席。 */
  instance?: number;
}

/** Structured result of one harness health check (core 返回，文案由 web 词典渲染). */
export interface HarnessCheck {
  id: string;
  params: Record<string, string | boolean>;
  ok: boolean;
}

/** 项目配置（附件存储目录 + 终端窗口行为；路径 null/缺省 = 全局默认）。 */
export interface ProjectStorage {
  images: string | null;
  files: string | null;
  /** 打开/唤出终端后顺手系统级隐藏窗口（缺省 false）。 */
  hideWindow?: boolean;
}

export interface ProjectStorageResult {
  storage: ProjectStorage;
  /** 生效目录（自定义 ?? 全局默认）——展示用，配置为空时就是它。 */
  effective: { images: string; files: string };
}

/** 项目文件索引的一行（浏览与搜索共用；表达式不在此面——那是会话域的
 *  `/sessions/:id/ref`，落定时现算）。 */
export interface ProjectFileEntry {
  /** 项目相对路径（正斜杠分隔）。 */
  path: string;
  name: string;
  kind: 'file' | 'dir';
  /** 搜索命中的字符区间 `[起点, 长度]`，供高亮。 */
  ranges?: [number, number][];
  /** 仅目录浏览模式（搜索模式不带，免得每键一堆 stat）。 */
  size?: number;
  mtime?: string;
  /** 条目本体是符号链接（lstat 判定；搜索模式同样不带）。 */
  symlink?: boolean;
  /** 嵌套 git 仓（子模块）目录：实际 HEAD 短 hash。 */
  head?: string;
  /** git 忽略着色（浏览模式才有；无 git / 查不动 = 不带）：`.gitignore` 命中
   *  与 `.git/info/exclude`（及全局 excludesFile）命中两种来源色值稍作区分。 */
  ignored?: 'gitignore' | 'exclude';
}

export interface ProjectFileListing {
  /** 项目绝对路径（面包屑头）。 */
  root: string;
  /** 当前目录（相对，'' = 根）。 */
  dir: string;
  entries: ProjectFileEntry[];
  total: number;
  /** 搜索满档即停：`total` 只是「至少这么多」，后面的没扫（浏览模式恒 false）。 */
  capped?: boolean;
  /** 索引到上限被截断（搜索退化为目录浏览）。 */
  truncated: boolean;
}

export const projectApi = {
  listProjects: (): Promise<ProjectRow[]> =>
    apiFetch<{ projects: ProjectRow[] }>('/projects').then((r) => r.projects),
  /** dashboard 注册项目（首启引导卡的「接项目」）：与 CLI init 同一份注册层，幂等。 */
  registerProject: (path: string): Promise<{ project: ProjectRow }> =>
    apiFetch<{ project: ProjectRow }>('/projects', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  /** 机器级 harness 安装态（引导卡）：与项目行内 600s 版本缓存分开的短 TTL 探测。 */
  harnessInstallStatus: (): Promise<
    Array<{
      harness: string;
      installed: boolean;
      version: string | null;
      /** 认证态（authProbe 槽缺席 = null；state 三档 + harness 细分 detail）。 */
      auth: { state: 'ok' | 'none' | 'unknown'; detail?: string; reason?: string } | null;
    }>
  > => apiFetch<{
    status: Array<{
      harness: string;
      installed: boolean;
      version: string | null;
      auth: { state: 'ok' | 'none' | 'unknown'; detail?: string; reason?: string } | null;
    }>;
  }>('/harness-install-status').then((r) => r.status),
  /** 归档项目面（仅基础信息；历史会话已在归档时清空）。 */
  listArchivedProjects: (): Promise<ProjectRow[]> =>
    apiFetch<{ projects: ProjectRow[] }>('/projects/archived').then((r) => r.projects),
  /** 归档：清空历史会话 + 管道文件，server 各消费面即刻跳过；项目行只留基础信息。 */
  archiveProject: (
    id: number,
  ): Promise<{
    project: ProjectRow;
    purged: { events: number; dispatches: number; sessions: number };
  }> => apiFetch(`/projects/${id}/archive`, { method: 'POST' }),
  /** 恢复：翻转归档位回活跃（会话历史不回来——归档是删除不是暂停）。 */
  restoreProject: (id: number): Promise<{ project: ProjectRow }> =>
    apiFetch<{ project: ProjectRow }>(`/projects/${id}/restore`, { method: 'POST' }),

  deleteProject: (id: number): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>(`/projects/${id}`, { method: 'DELETE' }),

  deleteProjectsBatch: (ids: number[]): Promise<{ ok: boolean; deleted: number }> =>
    apiFetch<{ ok: boolean; deleted: number }>('/projects/delete-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }),

  /** 项目迁移（复制语义）：起约后进度走 getMoveStatus 轮询；validate 失败 400。 */
  moveProject: (id: number, targetPath: string): Promise<{ ok: boolean; status: MoveStatus }> =>
    apiFetch<{ ok: boolean; status: MoveStatus }>(`/projects/${id}/move`, {
      method: 'POST',
      body: JSON.stringify({ targetPath }),
    }),
  getMoveStatus: (): Promise<{ status: MoveStatus }> =>
    apiFetch<{ status: MoveStatus }>('/projects/move/status'),
  cancelMoveProject: (): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>('/projects/move/cancel', { method: 'POST' }),
  /** 迁移完成后用户确认删旧目录（服务端校验非注册项目/非根非家）。 */
  discardOldProjectDir: (path: string): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>('/projects/move/discard-old', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  /** 项目列表拖动排序持久化：payload = 完整目标顺序（id 全量列表），幂等。 */
  reorderProjects: (ids: number[]): Promise<ProjectRow[]> =>
    apiFetch<{ projects: ProjectRow[] }>('/projects/order', {
      method: 'PUT',
      body: JSON.stringify({ ids }),
    }).then((r) => r.projects),
  /** Structured harness health checks (read-only; 批 8). */
  getHarnessChecks: (projectId: number): Promise<{ checks: HarnessCheck[] }> =>
    apiFetch<{ checks: HarnessCheck[] }>(`/projects/${projectId}/harness-checks`),
  /** Open a project directory in the OS file manager or a terminal.
   *  Web 终端预设下 target=terminal 改在 Runtime Host 起 headless shell 实例，
   *  回 instanceId 供 Web 终端 attach（外部终端路径没有该字段）。 */
  openProject: (
    projectId: number,
    target: 'explorer' | 'terminal',
  ): Promise<{ ok: boolean; target: string; path: string; instanceId?: string }> =>
    apiFetch<{ ok: boolean; target: string; path: string; instanceId?: string }>(
      `/projects/${projectId}/open`,
      {
        method: 'POST',
        body: JSON.stringify({ target }),
      },
    ),
  /** 关掉该项目的已开终端（cwd 恰为项目目录的 pane 逐个关，窗口里别的 pane 不动）。
   *  只关 `paneIds` 清单里的（关终端多选弹窗的勾选结果）——不提供一口气全关。 */
  closeProjectTerminal: (
    projectId: number,
    paneIds: readonly string[],
  ): Promise<{ ok: boolean; closed: number }> =>
    apiFetch<{ ok: boolean; closed: number }>(`/projects/${projectId}/close-terminal`, {
      method: 'POST',
      body: JSON.stringify({ paneIds }),
    }),
  /** 本项目名下可关的 pane（关终端多选弹窗的数据面）：cwd 恰为项目目录的那些。
   *  终端预设关不了远程 pane（wt 只数不关）→ 409 中文修法，不给空表装作没终端。 */
  listProjectPanes: (projectId: number): Promise<TerminalPane[]> =>
    apiFetch<{ panes: TerminalPane[] }>(`/projects/${projectId}/panes`).then((r) => r.panes),
  /** 在项目**已打开的终端**里起一个新会话（服务端复用该项目目录的既有 pane；
   *  没有已开终端时 409——前置条件由服务端把关，前端置灰只是同一事实的镜像）。
   *  `harness` = 起哪个（须为该项目的已接入 harness）；缺省取已接入里第一个能起的。
   *  `worktree` = git worktree 隔离起手（B5 最小切片；非 git 仓 / git 缺席 409）。 */
  startProjectSession: (
    projectId: number,
    harness?: Harness,
    worktree?: boolean,
    opts?: { primaryProjectId?: number | null },
  ): Promise<{ ok: boolean; command: string; projectContext?: { state: string; revision: number; effectiveAt: string | null; operationId: string } }> =>
    apiFetch<{ ok: boolean; command: string }>(`/projects/${projectId}/new-session`, {
      method: 'POST',
      body: JSON.stringify({
        ...(harness ? { harness } : {}),
        ...(worktree ? { worktree: true } : {}),
        ...(opts ? { projectContext: { primaryProjectId: opts.primaryProjectId ?? null } } : {}),
      }),
    }),
  /** headless 会话（B4 Agent Runtime）：Runtime Host 持 PTY 不开外部终端窗；
   *  返回 instanceId = 终端视图的锚点（/terminals/ws attach）。 */
  startHeadlessSession: (
    projectId: number,
    harness?: Harness,
    opts?: { primaryProjectId?: number | null },
  ): Promise<{ ok: boolean; command: string; instanceId: string }> =>
    apiFetch<{ ok: boolean; command: string; instanceId: string }>(
      `/projects/${projectId}/new-session`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(harness ? { harness } : {}),
          executionMode: 'headless',
          ...(opts ? { projectContext: { primaryProjectId: opts.primaryProjectId ?? null } } : {}),
        }),
      },
    ),
  /** headless 实例清单（B4 终端视图入口）。 */
  listAgentInstances: (projectId: number): Promise<AgentInstanceRow[]> =>
    apiFetch<{ instances: AgentInstanceRow[] }>(`/projects/${projectId}/agent-instances`).then((r) => r.instances),
  /** 关掉用户点名的 headless 实例（Runtime Host 里的 PTY 温和终止；只认本项目活的）。 */
  closeAgentInstances: (projectId: number, instanceIds: string[]): Promise<{ ok: boolean; killed: string[] }> =>
    apiFetch<{ ok: boolean; killed: string[] }>(`/projects/${projectId}/agent-instances/close`, {
      method: 'POST',
      body: JSON.stringify({ instanceIds }),
    }),
  /** 会话终端的可附加目标（按最近活跃排序）：只 1 个时不弹窗、直接开。
   *  `all` = 别的项目的 tab 也进候选（跨项目分屏落点用；缺省 = 现状只列本项目）。 */
  listProjectTerminals: (projectId: number, all = false): Promise<TerminalTarget[]> =>
    apiFetch<{ terminals: TerminalTarget[] }>(
      `/projects/${projectId}/terminals${all ? '?all=1' : ''}`,
    ).then((r) => r.terminals),
  /** 唤醒（切到前台）该项目的某个已开终端——targetId 取自 listProjectTerminals。 */
  focusProjectTerminal: (projectId: number, targetId: string): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>(`/projects/${projectId}/focus-terminal`, {
      method: 'POST',
      body: JSON.stringify({ targetId }),
    }),
  /** 系统级隐藏/恢复该项目某终端所在 OS 窗口；回切换后实况可见性。 */
  setProjectTerminalVisibility: (
    projectId: number,
    targetId: string,
    visibility: 'hide' | 'show',
  ): Promise<{ ok: boolean; visibility: 'visible' | 'hidden' }> =>
    apiFetch<{ ok: boolean; visibility: 'visible' | 'hidden' }>(
      `/projects/${projectId}/terminal-visibility`,
      { method: 'POST', body: JSON.stringify({ targetId, visibility }) },
    ),
  /** 查该项目某终端所在 OS 窗口此刻的可见性；拿不到 = null（前端不摆态）。 */
  getProjectTerminalVisibility: (
    projectId: number,
    targetId: string,
  ): Promise<{ visibility: 'visible' | 'hidden' | null }> =>
    apiFetch<{ visibility: 'visible' | 'hidden' | null }>(
      `/projects/${projectId}/terminal-visibility?targetId=${encodeURIComponent(targetId)}`,
    ),
  /** 项目存储路径（对话附件落盘目录）：GET 回配置 + 生效目录。 */
  getProjectStorage: (projectId: number): Promise<ProjectStorageResult> =>
    apiFetch<ProjectStorageResult>(`/projects/${projectId}/storage`),
  /** 保存项目配置（存储路径 + hideWindow）：空串/null = 清回全局默认；服务端校验绝对路径与可写。 */
  putProjectStorage: (
    projectId: number,
    storage: { images?: string | null; files?: string | null; hideWindow?: boolean },
  ): Promise<ProjectStorageResult> =>
    apiFetch<ProjectStorageResult>(`/projects/${projectId}/storage`, {
      method: 'PUT',
      body: JSON.stringify(storage),
    }),
  listAssets: (projectId: number): Promise<{ assets: AssetEntry[]; home: string }> =>
    apiFetch<{ projectPath: string; assets: AssetEntry[]; home: string }>(
      `/assets?projectId=${projectId}`,
    ).then((r) => ({ assets: r.assets, home: r.home })),
  /** Machine-level harness files for the global tree. */
  listGlobalFileAssets: (harness?: Harness): Promise<{ assets: AssetEntry[]; home: string }> =>
    apiFetch<{ assets: AssetEntry[]; home: string }>(
      `/global-file-assets${harness ? `?harness=${encodeURIComponent(harness)}` : ''}`,
    ).then((r) => ({
      assets: r.assets,
      home: r.home,
    })),
  /** 重跑 `weave init`（dashboard 触发，子进程跑 CLI；initVersionBehind / needsInit
   *  的自愈入口）。`harnesses` = 首接项目首跑时下发的勾选清单（项目还没落档，
   *  服务端无从读清单）；缺省走落档（重跑形态）。409 = 无 harness 或已有 init
   *  在飞；500 带 CLI 的 stderr 尾巴。 */
  runProjectInit: (projectId: number, harnesses?: Harness[]): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>(`/projects/${projectId}/init`, {
      method: 'POST',
      ...(harnesses?.length ? { body: JSON.stringify({ harnesses }) } : {}),
    }),

  // --- 项目文件数据面（索引浏览/搜索 + 根内只读预览） ---
  /** 项目文件索引的一页：`q` 非空 = `dir` 子树内模糊匹配，空 = 列 `dir` 的直接子项。 */
  listProjectFiles: (
    projectId: number,
    opts: {
      q?: string;
      dir?: string;
      limit?: number;
      /** 打开浏览器那一拍带上：索引立刻重建一次（之后按 git 指纹重验，不再每键重扫）。 */
      fresh?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<ProjectFileListing> => {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.dir) params.set('dir', opts.dir);
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.fresh) params.set('fresh', '1');
    const qs = params.toString();
    return apiFetch<ProjectFileListing>(
      `/projects/${projectId}/files${qs ? `?${qs}` : ''}`,
      opts.signal ? { signal: opts.signal } : {},
    );
  },
  /** 手动定向重建：只重扫 `dir` 子树（文件浏览器「刷新索引」按钮，await 新账回来）。 */
  refreshProjectFilesDir: (projectId: number, dir: string): Promise<{ at: number; files: number }> =>
    apiFetch<{ at: number; files: number }>(
      `/projects/${projectId}/files/refresh-dir?dir=${encodeURIComponent(dir)}`,
      { method: 'POST' },
    ),
  /** 预览栏的字节源（`<img src>` 与文本 fetch 共用；Content-Type 由服务端定）。 */
  projectFileUrl: (projectId: number, relPath: string): string =>
    `${API_BASE}/projects/${projectId}/file?path=${encodeURIComponent(relPath)}`,
  /** 预览正文：行号/选区都在前端按文本算，截断由服务端标在响应头上。 */
  projectFileText: async (
    projectId: number,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; truncated: boolean }> => {
    const res = await fetch(projectApi.projectFileUrl(projectId, relPath), signal ? { signal } : {});
    if (res.status === 401) markUnauthorized();
    if (!res.ok) throw new Error(await errorText(res));
    return { text: await res.text(), truncated: res.headers.get('x-weave-truncated') === '1' };
  },
  /** 复制文件进系统剪贴板（本机访问时 daemon 代笔写 OS 文件格式）；异机 409
   *  {local:false}——浏览器剪贴板协议写不进文件格式，调用方回落。 */
  copyProjectFile: async (projectId: number, relPath: string): Promise<{ ok: true; local: true } | { local: false }> => {
    const res = await fetch(`${API_BASE}/projects/${projectId}/file/copy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: relPath }),
    });
    if (res.status === 409) return { local: false };
    if (res.status === 401) markUnauthorized();
    if (!res.ok) throw new Error(await errorText(res));
    return { ok: true, local: true };
  },
};

