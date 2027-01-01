import fs from 'node:fs';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness, type Harness } from '@weavecode/core';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { messagingSurfaceFor } from '../../../surfaces.js';
import { defaultProjectOpener, terminalBackendFor } from '../../opener.js';
import { projectHarnesses } from '../../project-harnesses.js';
import { scheduleBootstrapInjection, spawnHeadlessInstance } from '../../session-open.js';
import { readDaemonSettings } from '../../settings.js';
import { PENDING_WT_PREFIX, createSessionWorktree, upsertWorktreeEntry } from '../../worktree.js';
import { scheduleHideWindow } from './storage.js';
import { callerAuthType } from '../../caller-scope.js';
import { resolveTaskProject } from '../../task-project.js';
import { sessionContextReadState, terminalLocatorKeyOf } from '../../session-context.js';

/**
 * 按任务重命名（new-session 可选 title）：spawn 时 sessionId 未定（宿主自己生成）
 * ——等首条 hook 事件把 pane env 报上来（或 codex 认领起点候选），按 env 与 spawn
 * 回执相等反查 sessionId，命中即挂 setPendingTitle。headless 分支没有 env 回执，
 * 按 spawn 回执的 instanceId 反查（hook 旁路 env 带 WEAVE_INSTANCE_ID）。走 pending
 * 而非 setTitle：宿主派生名（derived）会随后续事件经 diff 通道把 title 冲回——
 * pending 在场时 diff 臂忽略外部值，且名字经 hook 下发宿主同步（终端 tab 名也跟着变）。
 * 限时 30s 放弃；轮询 fire-and-forget。
 */
function scheduleSessionTitle(
  deps: WeaveServerDeps,
  origin: { env: Record<string, string> } | null,
  title: string,
  instanceId?: string,
): void {
  if ((!origin && !instanceId) || !deps.messageDeliverer) return;
  const deadline = Date.now() + 30_000;
  const poll = (): void => {
    setTimeout(() => {
      const sessionId = instanceId
        ? deps.messageDeliverer!.sessionIdOfInstance(instanceId)
        : deps.messageDeliverer!.sessionIdOfPaneEnv(origin!.env);
      if (sessionId) {
        deps.hookSessions?.setPendingTitle(sessionId, title);
        return;
      }
      if (Date.now() < deadline) poll();
      // 超时放弃：会话照常跑，只是没改名
    }, 500);
  };
  poll();
}

/**
 * 按已知 sessionId 挂 pending title（预建成功的 new-session）：id 在 spawn 前就
 * 拿到了，但会话行要等宿主侧落账（rollout session_meta / 首个 hook 事件）才存在
 * ——setPendingTitle 只对已存在的行生效，限时轮询行落库再挂。超时放弃：会话照常
 * 跑，只是没改名。
 */
function scheduleSessionTitleByKnownId(deps: WeaveServerDeps, sessionId: string, title: string): void {
  const deadline = Date.now() + 30_000;
  const poll = (): void => {
    setTimeout(() => {
      if (deps.hookSessions?.getBySessionId(sessionId)) {
        deps.hookSessions.setPendingTitle(sessionId, title);
        return;
      }
      if (Date.now() < deadline) poll();
    }, 500);
  };
  poll();
}

/**
 * 在项目里起一个新会话（new-session 路由与联邦 sessions.create 共用的执行核）。
 * harness 校验（integrated/canStartSession/501）在这里；调用方先做完自己的门
 * （存在性 404、请求体校验、caller 范围闸）。
 */
export async function startSessionInProject(
  deps: WeaveServerDeps,
  project: { id: number; name: string; path: string; superagent?: boolean },
  opts: {
    harness?: Harness;
    worktree?: boolean;
    target?: string;
    title?: string;
    /** MCP/联邦链建的会话强制隐藏（调用方不在终端跟前）。 */
    viaMcp?: boolean;
    /** 任务对象路径：给了就校验归属（projects/<项目>/** 归 <项目>），不符 409 拒建。 */
    taskPath?: string;
    /** headless（B4）：Runtime Host 持 PTY 不开外部终端窗（Agent Runtime 域）。 */
    executionMode?: 'headless';
    /** 超级代理宿主会话的跨项目元信息（主仓可空；关联项目由 agent 后写）。 */
    projectContext?: { primaryProjectId?: number | null };
    /** 创建 operation id（幂等重放由调用方处理）。 */
    operationId?: string;
  },
): Promise<
  | {
      ok: true;
      command: string;
      cwd: string;
      worktree?: string;
      instanceId?: string;
      sessionId?: string;
    }
  | { ok: false; status: number; error: string }
> {
  if (project.superagent && opts.viaMcp === true) {
    return {
      ok: false,
      status: 409,
      error: 'Superagent project sessions can only be created manually from the dashboard',
    };
  }
  if (opts.taskPath !== undefined) {
    const owner = resolveTaskProject(deps.projects, opts.taskPath, { superagentRoot: deps.superagentRoot });
    if (!owner.ok) return { ok: false, status: 409, error: owner.message };
    if (owner.projectId !== project.id) {
      return {
        ok: false,
        status: 409,
        error: `Task path belongs to project "${owner.projectName}" (projectId ${owner.projectId}, ${owner.reason}); create the session there`,
      };
    }
  }
  const integrated = await projectHarnesses(project.path, deps.harnesses);
  if (opts.harness !== undefined && !integrated.some((h) => h.id === opts.harness)) {
    return { ok: false, status: 409, error: `Harness "${opts.harness}" is not integrated in this project` };
  }
  const wanted = opts.harness ? [opts.harness] : integrated.map((h) => h.id);
  const picked = integrated.find((h) => wanted.includes(h.id) && h.canStartSession);
  const spec = picked ? deps.harnesses?.get(picked.id)?.resume : undefined;
  if (!spec?.bin) {
    return { ok: false, status: 501, error: `Harness "${wanted[0]}" cannot start an interactive session` };
  }
  const opener = deps.opener ?? defaultProjectOpener;
  try {
    const stat = await fs.promises.stat(project.path);
    if (!stat.isDirectory()) throw new Error(`Not a directory: ${project.path}`);
    // worktree 隔离（B5 最小切片）：起手建 worktree，会话 cwd 落进它（与会话级
    // 生命周期两端绑死：SessionEnd 后由 sweepWorktreeMerges 并回主干）。环境
    // 不支持（非 git 仓 / git 缺席）→ 409 如实报因，前端据此置灰——不炸、不回落。
    let cwd = project.path;
    let worktreePath: string | undefined;
    if (opts.worktree === true) {
      // sessionId 此刻未知（宿主自己生成）：先用占位键建目录与分支，登记按
      // 占位键记；首个会话事件到达时按 cwd 前缀认领改绑（claimPendingSessionWorktree，
      // 与起点候选 pending-origins 同一哲学）。
      const key = PENDING_WT_PREFIX + crypto.randomUUID();
      const created = await createSessionWorktree(project.path, key, deps.worktreeGitExec);
      if (!created.ok) {
        return { ok: false, status: created.unsupported ? 409 : 400, error: created.error ?? 'worktree unavailable' };
      }
      cwd = created.path!;
      worktreePath = created.path;
      if (deps.hooksDir) {
        upsertWorktreeEntry(deps.hooksDir, {
          sessionId: key,
          projectId: project.id,
          path: created.path!,
          branch: created.branch!,
          status: 'active',
          at: new Date().toISOString(),
        });
      }
    }
    const settings = await readDaemonSettings();
    const launchFlags = spec.launchFlags ? await spec.launchFlags() : [];
    const argv = [spec.bin, ...(spec.launchArgs ?? []), ...launchFlags];
    // headless 分叉（B4）：Runtime Host 持 PTY，不开外部终端窗——argv 同一份
    // （能力面取的 resume 规格），后续投递走 supervisor 的 stdin 通道。会话行
    // 照常由 hook 事件建档（env 带 WEAVE_INSTANCE_ID，宿主侧 hook 采集归因）。
    // 终端预设选 Web 终端时新会话一律起 headless（那是它的打开方式，客户端
    // 不必再传 mark；显式 executionMode 仍优先）。
    if (
      opts.executionMode === 'headless' ||
      terminalBackendFor(settings.terminal).hostsSessions === 'headless'
    ) {
      // 确定性身份预建（能力面可选）：宿主在 spawn 前给出会话 id（codex：短命
      // app-server 物化 rollout），TUI 以 openArgs(id) resume 形起、实例起手即绑
      // ——hook env 不归当前会话进程的 harness 靠它消除「占位卡永不退场」。
      // 失败（null）回落裸起：会话照常可用，绑定回到旧态（不更糟）。
      let preId: string | null = null;
      if (spec.precreate && spec.openArgs) {
        preId = await spec.precreate(cwd).catch(() => null);
      }
      const contextSvc = opts.projectContext && deps.sessionContexts ? deps.sessionContexts : null;
      if (preId && contextSvc) {
        contextSvc.create({
          sessionId: preId,
          hostProjectId: project.id,
          harness: picked!.id,
          primaryProjectId: opts.projectContext?.primaryProjectId ?? null,
          state: 'precreated',
        });
      }
      const spawned = await spawnHeadlessInstance(
        deps,
        { projectId: project.id, harness: picked!.id },
        {
          command: spec.bin,
          args: preId
            ? [...(spec.launchArgs ?? []), ...launchFlags, ...spec.openArgs!(preId)]
            : [...(spec.launchArgs ?? []), ...launchFlags],
          cwd,
          // 预建成功时 sessionId 已知：spawn 建行即绑、先绑再推快照（绑定落在
          // 推帧后会让前端拿到未绑行，占位卡凭空多一张）。
          harnessSessionId: preId,
          launchEnv: spec.launchEnv ? await spec.launchEnv() : undefined,
          resolvedCommand: spec.resolveBin?.() ?? undefined,
        },
      );
      if (!spawned.ok) {
        if (preId && contextSvc) contextSvc.deleteSessionContext(preId);
        if (opts.operationId) deps.sessionContexts?.updateOperation(opts.operationId, { state: 'failed', error: spawned.error });
        return spawned;
      }
      if (contextSvc) {
        if (preId) {
          contextSvc.bind(preId, picked!.id);
          if (opts.operationId) {
            contextSvc.updateOperation(opts.operationId, {
              state: 'bound',
              sessionId: preId,
              instanceId: spawned.instanceId,
            });
            contextSvc.createPending({
              instanceId: spawned.instanceId,
              operationId: opts.operationId,
              projectId: project.id,
              harness: picked!.id,
              expectedSessionId: preId,
              context: opts.projectContext ?? {},
            });
            contextSvc.claimPending(spawned.instanceId, preId);
          }
        } else if (opts.operationId) {
          contextSvc.createPending({
            instanceId: spawned.instanceId,
            operationId: opts.operationId,
            projectId: project.id,
            harness: picked!.id,
            expectedSessionId: null,
            context: opts.projectContext ?? {},
          });
        }
      }
      if (opts.operationId) {
        deps.sessionContexts?.updateOperation(opts.operationId, {
          state: 'spawned',
          instanceId: spawned.instanceId,
          ...(preId ? { sessionId: preId } : {}),
        });
      }
      // headless 的 title 认领：按 spawn 回执的 instanceId 反查（hook 旁路 env 带
      // WEAVE_INSTANCE_ID），origin 恒 null（无外部终端回执）。预建成功时 sessionId
      // 已知——等会话行落库（rollout session_meta / 首个 hook 事件）后直接挂 pending。
      if (typeof opts.title === 'string' && opts.title.trim()) {
        if (preId) scheduleSessionTitleByKnownId(deps, preId, opts.title.trim());
        else scheduleSessionTitle(deps, null, opts.title.trim(), spawned.instanceId);
      }
      const spawnedArgv = preId
        ? [spec.bin, ...(spec.launchArgs ?? []), ...launchFlags, ...spec.openArgs!(preId)]
        : argv;
      return {
        ok: true,
        command: spawnedArgv.join(' '),
        cwd,
        instanceId: spawned.instanceId,
        ...(preId ? { sessionId: preId } : {}),
      };
    }
    // 定点落子（可选 target = list_terminals 的 targetId）：能力归后端——enumerable
    // preset 才有定点通道，其余明确报因；目标没了 / 长满了 throw 转前端报因，
    // 绝不静默换落点（换了就是「点了 A 进了 B」）。
    const origin =
      typeof opts.target === 'string'
        ? await opener.runInTerminalAt!(cwd, argv, opts.target, settings.terminal)
        : await opener.runInTerminal(cwd, argv, settings.terminal);
    // 起点候选：sessionId 事后才知道（宿主自己生成）——spawn 回执先按
    // (harness, projectId) 排队，ingest 侧（hook 事件 / rollout session_meta）
    // 认领。只为 paneEnvSource='launch' 的 harness 记（'hook' 的 env 精确，
    // 起点只会引入过期源）。
    if (origin && picked && messagingSurfaceFor(picked.id).paneEnvSource === 'launch') {
      deps.messageDeliverer?.notePendingOrigin({
        harness: picked.id,
        projectId: project.id,
        env: origin.env,
      });
    }
    if (opts.projectContext && deps.sessionContexts) {
      const terminalKey = terminalLocatorKeyOf(origin?.env);
      if (opts.operationId) {
        deps.sessionContexts.createPending({
          instanceId: terminalKey ?? `op:${opts.operationId}`,
          operationId: opts.operationId,
          projectId: project.id,
          harness: picked!.id,
          expectedSessionId: null,
          context: opts.projectContext,
        });
        deps.sessionContexts.updateOperation(opts.operationId, { state: 'spawned' });
      }
    }
    // 引导注入（懒建档宿主的会话行加速）：spec 声明了 bootstrapText 才注入，
    // 文本 = `/rename <项目名>` 这类零模型命令，会话行即刻进列表。
    if (origin && picked && spec?.bootstrapText) {
      scheduleBootstrapInjection(deps, origin, spec.bootstrapText(project.name));
    }
    // 角标对账：新 pane 的 cwd 上报有一拍延迟（与 /open 同口径）。
    setTimeout(() => void deps.terminalRefresher?.refreshNow(), 600);
    // MCP 建的会话强制隐藏（调用方是编排/协调链，人不在终端跟前——刷一排窗
    // 只会淹任务栏）；dashboard 手动建的仍按项目 hideWindow 配置走。
    scheduleHideWindow(deps, project.id, cwd, 2500, opts.viaMcp === true);
    // 按任务重命名（可选 title）：spawn 时 sessionId 未定（宿主自己生成）——
    // 等首个会话事件把行建出来（inbox touch）再落 setTitle，限时放弃。
    // headless 分叉已在上面按 instanceId 认领并提前 return，这里只剩外部终端。
    if (typeof opts.title === 'string' && opts.title.trim()) {
      scheduleSessionTitle(deps, origin, opts.title.trim());
    }
    return { ok: true, command: argv.join(' '), cwd, ...(worktreePath ? { worktree: worktreePath } : {}) };
  } catch (e) {
    return { ok: false, status: 400, error: e instanceof Error ? e.message : 'Open failed' };
  }
}

/**
 * POST /projects/:id/new-session — 落进本项目的终端：命令 = harness 裸 bin（新会话，
 * 不带 resume 参数——`openArgs` 才是 resume），落点由终端后端的复用逻辑决定
 * （同项目目录的既有 pane 分屏 → 没有就新窗口；wezterm 连实例都没开则后端报因）。
 * **不要求「本项目已打开终端」**：没有就自己开一个，新建会话不靠先手动开终端。
 */
export async function handleProjectNewSessionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  const newSessionMatch = pathname.match(/^\/projects\/(\d+)\/new-session$/);
  if (!newSessionMatch || req.method !== 'POST') return false;
  const project = deps.projects.getById(Number(newSessionMatch[1]));
  if (!project) {
    sendJson(res, 404, { error: 'Project not found' });
    return true;
  }
  if (project.superagent && callerAuthType() === 'project-token') {
    sendJson(res, 409, {
      error: 'Superagent project sessions can only be created manually from the dashboard',
    });
    return true;
  }
  let body: {
    harness?: unknown;
    worktree?: unknown;
    target?: unknown;
    title?: unknown;
    taskPath?: unknown;
    __viaMcp?: unknown;
    executionMode?: unknown;
    projectContext?: unknown;
    operationId?: unknown;
  };
  try {
    body = JSON.parse((await readBody(req)) || '{}') as {
      harness?: unknown;
      executionMode?: unknown;
    };
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return true;
  }
  if (body.taskPath !== undefined && (typeof body.taskPath !== 'string' || !body.taskPath.trim())) {
    sendJson(res, 400, { error: 'Invalid "taskPath" (non-empty string)' });
    return true;
  }
  if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim())) {
    sendJson(res, 400, { error: 'Invalid "title" (non-empty string)' });
    return true;
  }
  if (body.worktree !== undefined && typeof body.worktree !== 'boolean') {
    sendJson(res, 400, { error: 'Invalid "worktree" (boolean)' });
    return true;
  }
  if (body.executionMode !== undefined && body.executionMode !== 'headless') {
    sendJson(res, 400, { error: 'Invalid "executionMode" (headless)' });
    return true;
  }
  if (body.target !== undefined && (typeof body.target !== 'string' || !body.target)) {
    sendJson(res, 400, { error: 'Invalid "target" (non-empty string)' });
    return true;
  }
  if (
    body.operationId !== undefined &&
    (typeof body.operationId !== 'string' || !body.operationId.trim() || body.operationId.length > 128)
  ) {
    sendJson(res, 400, { error: 'Invalid "operationId" (non-empty string)' });
    return true;
  }
  // 起哪个 harness = 项目 init 选择结果里的；请求体指定则用它。未接入的不许起
  // （不替用户跨配置起会话）；能起 = resume 槽有裸 bin 且宿主版本够
  // （canStartSession，版本闸见 project-harnesses），都不行 → 501。
  if (body.harness !== undefined && !isHarness(body.harness)) {
    sendJson(res, 400, { error: 'Invalid "harness"' });
    return true;
  }
  let projectContext: { primaryProjectId: number | null } | undefined;
  if (body.projectContext !== undefined) {
    if (
      !body.projectContext ||
      typeof body.projectContext !== 'object' ||
      Array.isArray(body.projectContext)
    ) {
      sendJson(res, 400, { error: 'Invalid "projectContext" (object expected)' });
      return true;
    }
    const pc = body.projectContext as Record<string, unknown>;
    if (Object.keys(pc).some((k) => k !== 'primaryProjectId')) {
      sendJson(res, 400, { error: 'Invalid "projectContext" field' });
      return true;
    }
    if (project.superagent !== true) {
      sendJson(res, 409, { error: 'project_context_unsupported' });
      return true;
    }
    if (pc.primaryProjectId !== undefined && pc.primaryProjectId !== null) {
      if (
        typeof pc.primaryProjectId !== 'number' ||
        !Number.isInteger(pc.primaryProjectId) ||
        pc.primaryProjectId <= 0
      ) {
        sendJson(res, 400, { error: 'Invalid "projectContext.primaryProjectId"' });
        return true;
      }
      const primary = deps.projects.getById(pc.primaryProjectId);
      if (!primary) {
        sendJson(res, 404, { error: 'Project not found' });
        return true;
      }
      if (primary.archivedAt) {
        sendJson(res, 409, { error: 'project_archived' });
        return true;
      }
      if (primary.superagent) {
        sendJson(res, 409, { error: 'project_unavailable' });
        return true;
      }
      projectContext = { primaryProjectId: primary.id };
    } else {
      projectContext = { primaryProjectId: null };
    }
  }
  if (
    body.worktree === true &&
    (project.superagent === true || body.projectContext !== undefined)
  ) {
    sendJson(res, 409, { error: 'project_context_worktree_unsupported' });
    return true;
  }
  const ctx = project.superagent === true ? (projectContext ?? { primaryProjectId: null }) : undefined;
  const contextSvc = ctx && deps.sessionContexts ? deps.sessionContexts : null;
  let operationId: string | undefined;
  if (contextSvc) {
    operationId =
      typeof body.operationId === 'string' ? body.operationId : crypto.randomUUID();
    const requestHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          projectId: project.id,
          harness: body.harness ?? null,
          worktree: body.worktree === true,
          target: body.target ?? null,
          title: body.title ?? null,
          taskPath: body.taskPath ?? null,
          viaMcp: body.__viaMcp === true,
          executionMode: body.executionMode ?? null,
          projectContext: ctx,
        }),
      )
      .digest('hex');
    const op = contextSvc.createOperation({
      operationId,
      projectId: project.id,
      harness: typeof body.harness === 'string' ? body.harness : '',
      requestHash,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    if (op.conflict) {
      sendJson(res, 409, { error: 'operation_conflict' });
      return true;
    }
    if (!op.created) {
      const row = op.row;
      if (row.result && row.state !== 'failed' && row.state !== 'expired' && row.state !== 'cancelled') {
        sendJson(res, 200, row.result);
        return true;
      }
      if (row.state === 'failed' || row.state === 'expired' || row.state === 'cancelled') {
        sendJson(res, 409, { error: row.error ?? 'Creation failed', operationId });
        return true;
      }
      sendJson(res, 409, { error: 'Operation in progress', operationId });
      return true;
    }
    contextSvc.updateOperation(operationId, { state: 'prepared' });
  }
  const result = await startSessionInProject(deps, project, {
    harness: body.harness as Harness | undefined,
    worktree: body.worktree === true,
    target: body.target as string | undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    taskPath: typeof body.taskPath === 'string' ? body.taskPath : undefined,
    viaMcp: body.__viaMcp === true,
    executionMode: body.executionMode === 'headless' ? 'headless' : undefined,
    ...(ctx ? { projectContext: ctx } : {}),
    ...(operationId ? { operationId } : {}),
  });
  if (!result.ok) {
    if (contextSvc && operationId) {
      contextSvc.updateOperation(operationId, { state: 'failed', error: result.error });
    }
    sendJson(res, result.status, { error: result.error });
    return true;
  }
  if (contextSvc && operationId) {
    const sessionId = result.sessionId ?? null;
    const row = sessionId ? contextSvc.get(sessionId) : null;
    const contextResponse = row
      ? {
          state: sessionContextReadState(row),
          revision: row.revision,
          effectiveAt: row.effectiveAt,
          operationId,
        }
      : {
          state: ctx?.primaryProjectId != null ? 'configured' : 'empty',
          revision: 1,
          effectiveAt: null,
          operationId,
        };
    const response = { ...result, projectContext: contextResponse };
    contextSvc.updateOperation(operationId, {
      state: sessionId ? 'active' : 'spawned',
      sessionId,
      instanceId: result.instanceId ?? null,
      result: response,
    });
    sendJson(res, 200, response);
    return true;
  }
  sendJson(res, 200, result);
  return true;
}
