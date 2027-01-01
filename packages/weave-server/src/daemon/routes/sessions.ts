import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir as osHomedir } from 'node:os';
import { z } from 'zod';
import { HARNESS_KEYS, HARNESS_SESSION_CONTROL, isHarness, type Harness } from '@weavecode/core';
import { aliasOfModel, modelAliasTargets, pidAliveOf, type ModelAliasTarget } from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import { purgeSession } from '../../hooks/session-purge.js';
import { isArchivedSession } from '../../hooks/session-sweeper.js';
import { readSessionArchiveDays } from '../settings.js';
import { activeViewers } from '../share-auth.js';
import { defaultWorktreeGitExec, readWorktreeRegistry } from '../worktree.js';
import {
  gitSummaryOf,
  peekSessionGitSummaries,
  provisionalGitSummary,
  readSessionGitStatus,
  sessionGitRepoKey,
  warmSessionGitSummaries,
} from '../session-git.js';
import { projectOfSession } from './session-insights/context.js';
import { hooksRoot } from '../../hooks/mirror.js';
import { openSessionTerminal, transcriptState } from '../session-open.js';
import { combinedInstancesOf, combinedLivenessOf } from '../liveness.js';
import { activitySurfaceFor, sessionModelsSurfaceFor, sessionTitleSurfaceFor } from '../../surfaces.js';
import { RpgRoutingDecisionRepository } from '../../rpg/routing.js';
import { verifySessionTarget } from '../session-target.js';
import { projectInScope, scopedProjectIds } from '../caller-scope.js';
import { sessionIdleRetentionMs } from '../../repositories/session-retention.js';
import { touchSessionActive } from '../../hooks/session-presence.js';
import type { SessionRow } from '../../repositories/session-rows.js';

const RenameSessionBody = z.object({ title: z.string().min(1).max(200) });
const foregroundRefreshedAt = new Map<string, number>();

/** 会话列表 / 改名 / 已读 / 删除 / 在默认终端打开（hooks-routes 拆出）。 */
export async function handleSessionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 前端前台会话/项目上报：只刷新当前有效会话对应仓库的 git 状态 ----
  if (pathname === '/session-git/foreground' && req.method === 'POST') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    let body: { projectId?: unknown; sessionIds?: unknown };
    try {
      body = (await readJson(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const projectId =
      typeof body?.projectId === 'number' && Number.isInteger(body.projectId) && body.projectId > 0
        ? body.projectId
        : undefined;
    const sessionIds = Array.isArray(body?.sessionIds)
      ? body.sessionIds
          .filter((id): id is string => typeof id === 'string' && id !== '')
          .slice(0, 32)
      : [];
    if (projectId === undefined && sessionIds.length === 0) {
      sendJson(res, 400, { error: 'Missing "projectId" or "sessionIds"' });
      return true;
    }
    const worktrees = readWorktreeRegistry(deps.hooksDir ?? hooksRoot());
    const cwds = new Set<string>();
    if (projectId !== undefined) {
      const project = deps.projects.getById(projectId);
      if (project && projectInScope(project.id)) cwds.add(project.path);
    }
    for (const sessionId of sessionIds) {
      const session = deps.hookSessions.getBySessionId(sessionId);
      if (!session?.projectId) continue;
      const project = deps.projects.getById(session.projectId);
      if (!project || !projectInScope(project.id)) continue;
      cwds.add(worktrees[sessionId]?.path ?? project.path);
    }
    const exec = deps.worktreeGitExec ?? defaultWorktreeGitExec;
    for (const cwd of cwds) {
      const repoKey = sessionGitRepoKey(cwd);
      const now = Date.now();
      if (now - (foregroundRefreshedAt.get(repoKey) ?? 0) < 2_000) continue;
      foregroundRefreshedAt.set(repoKey, now);
      const status = await readSessionGitStatus(cwd, exec, { fresh: true });
      const summary = gitSummaryOf(status) ?? provisionalGitSummary(cwd);
      deps.dataBus?.emit({
        key: 'sessionGit',
        payload: { repoKey: status.repoKey ?? repoKey, summary },
      });
    }
    sendJson(res, 200, { ok: true, repos: cwds.size });
    return true;
  }

  // ---- 会话列表 / 改名 / 已读 / 删除 / 在默认终端打开 ----
  if (pathname === '/sessions' && req.method === 'GET') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    const projectIdRaw = url.searchParams.get('projectId');
    const projectId = projectIdRaw != null && projectIdRaw !== '' ? Number(projectIdRaw) : undefined;
    // 增量补丁（`?ids=a,b`）：一条 hook 事件只改它自己那条会话的判据，前端据此
    // 只补那几行——不然工具调用一票接一票时等于每拍把 200 行全部重算一遍。
    const idsRaw = url.searchParams.get('ids');
    const sessionIds = idsRaw
      ? idsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 100)
      : undefined;
    const hookSessions = deps.hookSessions;
    const scopeProjects = scopedProjectIds();
    const idleRetentionMs = sessionIdleRetentionMs();
    let rows: SessionRow[];
    if (deps.dbReads) {
      try {
        rows = await deps.dbReads.listWithCounts(
          projectId,
          sessionIds,
          scopeProjects,
          idleRetentionMs,
        );
      } catch {
        rows = hookSessions.listWithCounts(projectId, sessionIds);
      }
    } else {
      rows = hookSessions.listWithCounts(projectId, sessionIds);
    }
    const projectInfoCache = new Map<number, { name: string; path: string } | null>();
    const projectInfoOf = (projectId: number | null): { name: string; path: string } | null => {
      if (projectId === null) return null;
      if (projectInfoCache.has(projectId)) return projectInfoCache.get(projectId)!;
      const project = deps.projects.getById(projectId);
      const info = project ? { name: project.name, path: project.path } : null;
      projectInfoCache.set(projectId, info);
      return info;
    };
    // 判活随返回（claude 注册表 + codex 锁探针缓存）：true/false=判得动，
    // null=判不动（新鲜会话）不猜
    const liveness = combinedLivenessOf();
    // Web 终端可打开性（B4）：只认「活着的 headless 实例 + 已首绑会话」——
    // 外部终端里的会话没有可 attach 的 PTY，前端据此置灰而不是开一条必 409 的路。
    const liveHeadless = new Map<string, string>();
    for (const inst of deps.agentInstances?.listHeadless() ?? []) {
      if (inst.harnessSessionId && (inst.status === 'running' || inst.status === 'starting')) {
        liveHeadless.set(inst.harnessSessionId, inst.id);
      }
    }
    // 已收纳分区（判据唯一实现 = isArchivedSession）：默认列表不含收纳区
    // （`?archive=omit`），展开才单独取（`?archive=only`）——下游的重字段
    // （宿主标题反查、转录/模型探测）只对真正发出的一批算。`?ids=` 增量补丁
    // 按 id 取，不分区。实例账（supervisor 事件驱动的权威账）盖过注册表兜底：
    // 有活 headless 实例的会话不判收纳——活实例在跑的会话沉进收纳区 = 反向
    // 双卡的成因（claude 的注册表兜底在进程真死时判 false，实例账优先）。
    const archiveMode = url.searchParams.get('archive');
    const light = url.searchParams.get('light') === '1';
    const archivedIds = new Set<string>();
    /** projectId（'' = 无项目）→ 已收纳条数：列表是按项目渲染的，折叠头的计数要分项目。 */
    const archivedByProject: Record<string, number> = {};
    const aliveBySession = new Map<string, boolean | null>();
    for (const s of rows) aliveBySession.set(s.sessionId, pidAliveOf(s, liveness));
    if (!sessionIds) {
      const days = readSessionArchiveDays();
      if (days > 0) {
        const now = Date.now();
        const pending = new Set((deps.questionTracker?.snapshot() ?? []).map((q) => q.sessionId));
        const busy = new Set(
          (deps.hookDispatches?.list({ limit: 200 }) ?? [])
            .filter((d) => d.status !== 'succeeded' && d.sessionId)
            .map((d) => d.sessionId as string),
        );
        for (const s of rows) {
          const alive = aliveBySession.get(s.sessionId) ?? null;
          if (
            isArchivedSession(s, {
              days,
              now,
              pidAlive: liveHeadless.has(s.sessionId) || alive === true ? true : alive,
              pendingIds: pending,
              busyIds: busy,
            })
          ) {
            archivedIds.add(s.sessionId);
            const key = String(s.projectId ?? '');
            archivedByProject[key] = (archivedByProject[key] ?? 0) + 1;
          }
        }
      }
    }
    const sessions =
      archiveMode === 'omit'
        ? rows.filter((s) => !archivedIds.has(s.sessionId))
        : archiveMode === 'only'
          ? rows.filter((s) => archivedIds.has(s.sessionId))
          : rows;
    const tracker = deps.activityTracker;
    if (tracker) {
      await Promise.all(
        sessions.map(async (s) => {
          if (!s.harness || typeof tracker.reconcileShells !== 'function') return;
          let running = false;
          for (const sh of tracker.shellsOf(s.sessionId).values()) {
            if (sh.status === 'running') {
              running = true;
              break;
            }
          }
          if (!running) return;
          const surface = activitySurfaceFor(s.harness);
          if (!surface?.shellExited) return;
          await tracker.reconcileShells(s.sessionId, surface, projectInfoOf(s.projectId)?.path ?? null);
        }),
      );
    }
    const hasRunningShellOf = (sessionId: string): boolean => {
      const shells = tracker?.shellsOf(sessionId);
      if (!shells) return false;
      for (const sh of shells.values()) if (sh.status === 'running') return true;
      return false;
    };
    // 分享角标（会话卡分享图标 + 观看数；项目卡聚合同一批）：一次全表，不逐行查。
    const shareCounts = new Map<string, number>();
    const shareViewers = new Map<string, number>();
    for (const share of deps.sessionShares?.listAll() ?? []) {
      if (share.revoked) continue;
      shareCounts.set(share.sessionId, (shareCounts.get(share.sessionId) ?? 0) + 1);
      const v = activeViewers().get(share.id) ?? 0;
      if (v > 0) shareViewers.set(share.sessionId, (shareViewers.get(share.sessionId) ?? 0) + v);
    }
    // （在途消息角标不在这里：走 SSE push 'inflightCounts'，见 InflightCountsRefresher）
    // 同会话活实例清单（claude 注册表）：>1 = Web 终端与外部终端双开，
    // 两份进程写同一份转录——前端据此亮告警、入口据此拒绝再开一个。
    const instancesById = combinedInstancesOf();
    // 会话所在可见屏幕（列表分块）：探测要吃子进程，只能回隐藏刷新器的**上次快照**
    // （null = 反查不到，不分组），增量经 push 'terminalTopology' 到达——同角标口径。
    const screens = deps.terminalRefresher?.lastSnapshot?.terminals ?? {};
    // 未建档的活实例不进会话列表（会话列表只放真实会话，2026-12-08 用户裁决）：
    // 启动反馈/首条消息/终端/关闭的入口由前端从 agent-instances 快照帧派生
    // （web startupEntries）。发送链照旧经 unboundInstanceOf 认 instanceId。
    // 模型别名 → 真名（claude 的 `ANTHROPIC_DEFAULT_<别名>_MODEL` 约定）：下拉要两个
    // 都摆，转录里照会的真名也得认回别名那档。按 harness 分面，各问各的词表。
    // 每次响应都下发全量 harness 目录（`?ids=` 单行补拉也完整）：前端按 harness
    // 取词表，局部响应缺键会把别家会话的下拉词表冲掉。
    const catalog: Record<string, ModelAliasTarget[]> = {};
    const homedir = osHomedir();
    for (const h of HARNESS_KEYS) {
      const names = HARNESS_SESSION_CONTROL[h]?.modelNames ?? [];
      if (names.length > 0) {
        catalog[h] = modelAliasTargets(names);
        continue;
      }
      // 静态表留空的 harness（模型目录随宿主/网关变）：问 harness 自己的目录面
      catalog[h] = (await sessionModelsSurfaceFor(h)?.list({ homedir })) ?? [];
    }
    // 宿主侧当前生效名（titles 面，claude = 注册表落盘名）：`#` 引用序列化成
    // `#<名>` 收件人标注、宿主 SendMessage 按名字寻址——pending 改名宿主还没消费，
    // 引用必须用宿主认的名；pending 名只作选择器展示（read 失败回落库 title）。
    const effectiveTitles = new Map<string, string>();
    const titleIdsByHarness = new Map<Harness, string[]>();
    for (const s of sessions) {
      if (!isHarness(s.harness)) continue;
      const list = titleIdsByHarness.get(s.harness);
      if (list) list.push(s.sessionId);
      else titleIdsByHarness.set(s.harness, [s.sessionId]);
    }
    for (const [harness, ids] of titleIdsByHarness) {
      const surface = sessionTitleSurfaceFor(harness);
      if (!surface) continue;
      try {
        if (surface.sessionTitlesOf) {
          for (const [id, name] of await surface.sessionTitlesOf(ids)) {
            if (name) effectiveTitles.set(id, name);
          }
        } else {
          for (const id of ids) {
            const name = await surface.sessionTitleOf(id);
            if (name) effectiveTitles.set(id, name);
          }
        }
      } catch {
        // 读失败不拦列表
      }
    }
    const worktreeRegistry = readWorktreeRegistry(deps.hooksDir ?? hooksRoot());
    const gitCwdOf = (s: { sessionId: string; projectId: number | null }): string | null =>
      worktreeRegistry[s.sessionId]?.path ?? projectInfoOf(s.projectId)?.path ?? null;
    const worktreeBranchByCwd = new Map<string, string>();
    for (const s of sessions) {
      const wt = worktreeRegistry[s.sessionId];
      if (wt && !worktreeBranchByCwd.has(wt.path)) worktreeBranchByCwd.set(wt.path, wt.branch);
    }
    const gitCwds = sessions
      .map(gitCwdOf)
      .filter((cwd): cwd is string => cwd !== null);
    const uniqueGitCwds = [...new Set(gitCwds)];
    const gitByCwd = peekSessionGitSummaries(uniqueGitCwds);
    const provisionalByCwd = new Map<string, ReturnType<typeof provisionalGitSummary>>();
    for (const cwd of uniqueGitCwds) {
      if (!gitByCwd.has(cwd)) {
        provisionalByCwd.set(cwd, provisionalGitSummary(cwd, worktreeBranchByCwd.get(cwd) ?? null));
      }
    }
    warmSessionGitSummaries(
      uniqueGitCwds.filter((cwd) => !gitByCwd.has(cwd)),
      deps.worktreeGitExec ?? defaultWorktreeGitExec,
      (cwd, repoKey, summary) => {
        deps.dataBus?.emit({
          key: 'sessionGit',
          payload: { repoKey, summary: summary ?? provisionalByCwd.get(cwd) ?? null },
        });
      },
    );
    const turnOpenIds = sessions
      .filter((s) => s.turnOpen === true)
      .map((s) => s.sessionId);
    const lastMainById = new Map<string, string>();
    if (turnOpenIds.length > 0) {
      if (deps.dbReads) {
        try {
          const batch = await deps.dbReads.lastMainEventAtMany(turnOpenIds);
          for (const [id, at] of Object.entries(batch)) lastMainById.set(id, at);
        } catch {
          for (const id of turnOpenIds) {
            const at = hookSessions.lastMainEventAtOf(id);
            if (at !== null) lastMainById.set(id, at);
          }
        }
      } else {
        for (const id of turnOpenIds) {
          const at = hookSessions.lastMainEventAtOf(id);
          if (at !== null) lastMainById.set(id, at);
        }
      }
    }
    sendJson(res, 200, {
      sessions: sessions.map((s) => {
        const lastMain =
          s.turnOpen === true
            ? (lastMainById.get(s.sessionId) ?? s.lastSeenAt)
            : undefined;
        const snap = light
          ? deps.sessionProbe?.lightSnapshotOf(s.sessionId, lastMain)
          : deps.sessionProbe?.snapshotOf(s.sessionId, lastMain);
        const model = light
          ? (deps.sessionProbe?.peekModel(s.sessionId) ?? null)
          : (snap?.model ?? null);
        const present = snap?.transcriptPresent ?? null;
        // 会话 worktree 状态（B5 最小切片）：登记在 cache 档（只解 daemon 重启）。
        // 无登记 = null（大多数会话不隔离，字段缺席即普通会话）。
        const worktree = worktreeRegistry[s.sessionId] ?? null;
        const projectInfo = projectInfoOf(s.projectId);
        // 「在终端打开」的能力位：harness 的 resume 槽声明了交互式 openArgs 才有。
        // web 只渲染这个字段，不自带 harness 白名单（路由侧仍做同样的 501 校验）。
        const resume = isHarness(s.harness) ? deps.harnesses?.get(s.harness)?.resume : undefined;
        return {
          ...s,
          projectName: projectInfo?.name ?? null,
          projectPath: projectInfo?.path ?? null,
          /** 宿主当前生效名（`#` 引用序列化用它；null = 读不到，前端回落 title）。 */
          effectiveTitle: effectiveTitles.get(s.sessionId) ?? s.title,
          // 判活三态（harness liveness 图）并 headless 实例账：实例账是 supervisor
          // 的 started/exited 事件驱动的权威账（agy 无宿主注册表，TUI 进程判不动，
          // 但 weave spawn 的 web PTY 实例有 status=running）——「有活实例」= 活，
          // 关 pane 按钮与终端绿标由此点亮；liveness 图与实例账都不判的仍是 null。
          pidAlive: aliveBySession.get(s.sessionId) ?? (liveHeadless.has(s.sessionId) ? true : null),
          /** 该会话当前的活实例数（0/1/2+）：>1 = 双开，写入会交错。 */
          liveInstances: (instancesById.get(s.sessionId) ?? []).length,
          /** 后台 shell 有 running 项（状态机据此保持运行中，不按回合静默超时误判）。 */
          hasRunningShell: hasRunningShellOf(s.sessionId),
          canOpenTerminal: !!(resume?.supported && resume.openArgs),
          /** Web 终端锚点（活着的 headless 实例 id）；null = 没有可 attach 的实例。 */
          webInstanceId: liveHeadless.get(s.sessionId) ?? null,
          /** 只读分享角标：未吊销的分享数 / 正被观看的访客数。 */
          shareCount: shareCounts.get(s.sessionId) ?? 0,
          shareViewers: shareViewers.get(s.sessionId) ?? 0,
          terminal: screens[s.sessionId] ?? null,
          // 会话 worktree（隔离域 + 并回状态）：见上方 worktree 取值。
          worktree: worktree && {
            path: worktree.path,
            branch: worktree.branch,
            status: worktree.status,
            ...(worktree.message ? { message: worktree.message } : {}),
          },
          gitKey: (() => {
            const cwd = gitCwdOf(s);
            return cwd ? sessionGitRepoKey(cwd) : null;
          })(),
          git: (() => {
            const cwd = gitCwdOf(s);
            return cwd ? (gitByCwd.get(cwd) ?? provisionalByCwd.get(cwd) ?? null) : null;
          })(),
          // 已中断（转录最后一条标记晚于最后一条主回合事件）：只有「看着还在跑」的会话才现算
          interruptedAt: snap?.interruptedAt ?? null,
          // 当前模型：换模型落定由 `PostModelSwitch` 先说（标签立刻跟得上），转录
          // 只在 assistant 消息上照会——两边取更晚的那个；null = 不知道（不猜）。
          model,
          // 同一个模型的**别名**（`/model` 收的那个）：网关把别名换成自家 ID，转录里
          // 只见真名；认不出 = null，前端回落显示真名。
          modelAlias: aliasOfModel(catalog[s.harness ?? ''] ?? [], model),
          // 执行模式（最后已知）：默认事件 permission_mode 优先、转录兜底；harness 可经
          // transcript probe 的 resolveMode 改写优先级（codex 以 rollout 的
          // permission_profile + approval_policy 为准，事件只有 default / bypassPermissions）。
          mode: light ? null : (snap?.mode ?? null),
          // 推理档位（hook 事件自带的 `effort.level`）：状态栏 `thinking` 块的事实，
          // 与模型/模式同口径（只放内存、最后已知、没上报过即 null）。
          effort: light ? null : (snap?.effort ?? null),
          // 上下文窗口占用（转录最后一条 assistant 的 usage 四项之和，「上一轮完成
          // 时」）：对话页摆当前上下文读数用；没跑过一轮 / 没转录 = null。
          contextTokens: light ? null : (snap?.contextTokens ?? null),
          // 宿主报的上下文窗口大小（如 codex token_count 的 model_context_window）；
          // null = 宿主没报，前端按模型名档位推。
          contextWindow: light ? null : (snap?.contextWindow ?? null),
          // 转录还在不在（与 `claude --resume` 认的那份文件对齐）：false = 接不回来了，
          // 行内给提示、「打开」禁用；null = 判不动（该 harness 没有转录概念，或这个
          // 会话还没跑过——刚建的会话转录文件尚未写入，没内容不等于丢过）。
          transcriptPresent: transcriptState(present, s.hasRun),
        };
      }),
      /** projectId（'' = 无项目）→ 已收纳条数（与 `sessions` 是否含收纳区无关）：
       *  列表按项目渲染，折叠头的计数分项目给。`?ids=` 增量补丁不算分区，不给。 */
      archivedByProject: sessionIds ? undefined : archivedByProject,
      modelCatalog: catalog,
    });
    return true;
  }

  // ---- 未读消息数（会话卡「有更新」角标）：按服务端已读位置之后的对话消息计数 ----
  if (pathname === '/sessions/unread-counts' && req.method === 'POST') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    let sessionIds: string[] = [];
    try {
      const body = (await readJson(req)) as { sessionIds?: unknown } | null;
      const raw = body?.sessionIds;
      if (Array.isArray(raw)) {
        sessionIds = raw
          .filter((v): v is string => typeof v === 'string' && v !== '')
          .slice(0, 200);
      }
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const scopeProjects = scopedProjectIds();
    let counts: Record<string, number>;
    if (deps.dbReads) {
      try {
        counts = await deps.dbReads.unreadCountsFor(sessionIds, scopeProjects);
      } catch {
        counts = deps.hookSessions.unreadCountsFor(sessionIds);
      }
    } else {
      counts = deps.hookSessions.unreadCountsFor(sessionIds);
    }
    sendJson(res, 200, { counts });
    return true;
  }

  // ---- 会话 git 状态（按仓库共享快照；手动刷新后经 sessionGit 推送同步全部卡片） ----
  const gitMatch = pathname.match(/^\/sessions\/([^/]+)\/git-status$/);
  if (gitMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(gitMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const worktree = readWorktreeRegistry(deps.hooksDir ?? hooksRoot())[sessionId];
    const cwd = worktree?.path ?? project.path;
    const status = await readSessionGitStatus(cwd, deps.worktreeGitExec ?? defaultWorktreeGitExec);
    sendJson(res, 200, status);
    return true;
  }
  const gitRefreshMatch = pathname.match(/^\/sessions\/([^/]+)\/git-status\/refresh$/);
  if (gitRefreshMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(gitRefreshMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const worktree = readWorktreeRegistry(deps.hooksDir ?? hooksRoot())[sessionId];
    const cwd = worktree?.path ?? project.path;
    const status = await readSessionGitStatus(cwd, deps.worktreeGitExec ?? defaultWorktreeGitExec, {
      fresh: true,
    });
    const summary = gitSummaryOf(status) ?? provisionalGitSummary(cwd);
    if (status.repoKey) {
      deps.dataBus?.emit({ key: 'sessionGit', payload: { repoKey: status.repoKey, summary } });
    }
    sendJson(res, 200, status);
    return true;
  }

  // ---- 派单前项目归属核验（只读） ----
  const targetCheckMatch = pathname.match(/^\/sessions\/([^/]+)\/target-check$/);
  if (targetCheckMatch && req.method === 'GET') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(targetCheckMatch[1]!);
    const rawProjectId = url.searchParams.get('expectedProjectId');
    const expectedProjectPath = url.searchParams.get('expectedProjectPath')?.trim() || undefined;
    let expectedProjectId: number | undefined;
    if (rawProjectId != null && rawProjectId !== '') {
      const parsed = Number(rawProjectId);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        sendJson(res, 400, { error: 'Invalid expectedProjectId' });
        return true;
      }
      expectedProjectId = parsed;
    }
    if (expectedProjectId === undefined && expectedProjectPath === undefined) {
      sendJson(res, 400, { error: 'expectedProjectId or expectedProjectPath is required' });
      return true;
    }
    const checked = verifySessionTarget(deps.hookSessions, deps.projects, sessionId, {
      ...(expectedProjectId !== undefined ? { projectId: expectedProjectId } : {}),
      ...(expectedProjectPath !== undefined ? { projectPath: expectedProjectPath } : {}),
    });
    if (checked.reason === 'session-not-found') {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    sendJson(res, 200, checked);
    return true;
  }

  // ---- 标记已读（跨终端共享的已读位置）：打开会话看到最新消息时上报 ----
  const readMatch = pathname.match(/^\/sessions\/([^/]+)\/read$/);
  if (readMatch && req.method === 'POST') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(readMatch[1]!);
    if (!deps.hookSessions.getBySessionId(sessionId)) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    let eventId: number | null = null;
    try {
      const body = (await readJson(req)) as { eventId?: unknown } | null;
      if (typeof body?.eventId === 'number' && Number.isFinite(body.eventId) && body.eventId > 0) {
        eventId = body.eventId;
      }
    } catch {
      // 空 body 合法：缺省标到该会话当前最新对话消息
    }
    touchSessionActive(sessionId);
    const result = deps.hookSessions.markRead(sessionId, eventId);
    if (result.changed) {
      deps.dataBus?.emit({
        key: 'sessionRead',
        payload: { sessionId, lastReadEventId: result.lastReadEventId },
      });
    }
    sendJson(res, 200, { lastReadEventId: result.lastReadEventId });
    return true;
  }

  // ---- 会话页面在场心跳：内存压力回收跳过正在查看的会话 ----
  const activeMatch = pathname.match(/^\/sessions\/([^/]+)\/active$/);
  if (activeMatch && req.method === 'POST') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(activeMatch[1]!);
    if (!deps.hookSessions.getBySessionId(sessionId)) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    touchSessionActive(sessionId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  const sessionMatch = pathname.match(/^\/sessions\/([^/]+)$/);
  if (sessionMatch && req.method === 'PATCH') {
    if (!deps.hookSessions) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(sessionMatch[1]!);
    if (!deps.hookSessions.getBySessionId(sessionId)) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    try {
      const body = RenameSessionBody.parse(await readJson(req));
      // 宿主侧名字写通道（titles 面的 setSessionTitle，codex = thread/name/set）：
      // 写宿主成功才落库，不挂 pending——该通道无 hook 回执，挂了永不 confirm、
      // 徽标常驻。失败如实报错。claude 的面只有读半边，仍旧走下面的 pending 管线。
      const latest = deps.hookEvents?.listBySession(sessionId, 1);
      const src = latest?.[latest.length - 1]?.source;
      const titleSurface = isHarness(src) ? sessionTitleSurfaceFor(src) : null;
      if (titleSurface?.setSessionTitle) {
        try {
          await titleSurface.setSessionTitle(sessionId, body.title);
        } catch (err) {
          sendJson(res, 502, { error: err instanceof Error ? err.message : 'Host rename failed' });
          return true;
        }
        const session = deps.hookSessions.setTitle(sessionId, body.title);
        if (session?.projectId != null) deps.hookMirror?.syncProject(session.projectId);
        sendJson(res, 200, { session });
        return true;
      }
      const session = deps.hookSessions.setPendingTitle(sessionId, body.title);
      // 改名挂起/撤销即时进 mirror——不然要等到下一个 hook 事件才同步
      if (session?.projectId != null) deps.hookMirror?.syncProject(session.projectId);
      sendJson(res, 200, { session });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    }
    return true;
  }

  // ---- 删会话（手动）：会话行 + 该会话的采集事件 + 指令池派发一并清 ----
  if (sessionMatch && req.method === 'DELETE') {
    if (!deps.hookSessions || !deps.hookEvents) {
      sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(sessionMatch[1]!);
    const session = deps.hookSessions.getBySessionId(sessionId);
    if (!session) {
      sendJson(res, 404, { error: 'Session not found' });
      return true;
    }
    // 先停掉该会话的活实例/终端：headless 进程不杀的话，下一笔 hook 事件会把
    // 刚删的会话行重新建出来（2027-01-01 实测：删后 12 小时被跨会话消息复活）。
    const liveInstances = deps.agentInstances?.liveBySession(sessionId) ?? [];
    let stopped = 0;
    for (const inst of liveInstances) {
      try {
        await deps.runtimeSupervisor?.killInstance(inst.id);
        stopped++;
      } catch {
        /* 实例已失联：继续收其余实例并尝试关 pane */
      }
    }
    if (stopped === 0) {
      await deps.messageDeliverer?.closePane(sessionId).catch(() => {});
    }
    const purged = purgeSession(
      {
        sessions: deps.hookSessions,
        events: deps.hookEvents,
        dispatches: deps.hookDispatches,
        deliverer: deps.messageDeliverer,
        watches: deps.sessionWatches,
        orchestrations: deps.orchestrations,
        questions: deps.questionTracker,
        sideQuestions: deps.sideQuestions?.repo,
        extensionBindings: deps.extensionBindings,
        extensionExecutions: deps.extensionExecutions,
        routingDecisions: deps.rpgRoles ? new RpgRoutingDecisionRepository(deps.rpgRoles.db) : undefined,
        probe: deps.sessionProbe,
        uploads: deps.uploads,
        transcriptStore: deps.transcriptStore,
        artifacts: deps.sessionArtifacts,
        sessionContexts: deps.sessionContexts,
      },
      sessionId,
    );
    if (session.projectId != null) deps.hookMirror?.syncProject(session.projectId);
    sendJson(res, 200, { ok: true, sessionId, ...purged });
    return true;
  }

  // ---- 在默认终端打开会话：spawn 独立终端跑 harness 交互式 resume（如
  // `claude --resume <id>`）——opener 的 detached+unref 保证进程不随 daemon 退出 ----
  const openTermMatch = pathname.match(/^\/sessions\/([^/]+)\/open-terminal$/);
  if (openTermMatch && req.method === 'POST') {
    const sessionId = decodeURIComponent(openTermMatch[1]!);
    // 多终端弹窗选定的目标（可选）：定点附加到那个 tab；缺省 = 自动选落点。
    // wait=true 等会话就绪（SessionStart / 注册表回落，最多 15s）并返回 ack；
    // 缺省仍立即返回（前端与既有调用方兼容）。
    let target: string | undefined;
    let wait = false;
    try {
      const raw = (await readJson(req)) as { target?: unknown; wait?: unknown };
      if (typeof raw?.target === 'string' && raw.target) target = raw.target;
      if (raw?.wait === true) wait = true;
    } catch {
      // 空 body 合法（老前端不带 body）——不是 JSON 就当没给 target/wait
    }
    const result = await openSessionTerminal(deps, sessionId, target, wait ? { wait: true } : undefined);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      sessionId: result.sessionId,
      command: result.command,
      cwd: result.cwd,
      ...(result.target ? { target: result.target } : {}),
      ...(result.instanceId ? { instanceId: result.instanceId } : {}),
      ...(result.ack ? { ack: result.ack } : {}),
    });
    return true;
  }

  return false;
}
