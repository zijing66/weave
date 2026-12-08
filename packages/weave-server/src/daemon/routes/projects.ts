import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness, HARNESS_KEYS, type Harness } from '@weavecode/core';
import { HARNESS_DRIVERS, HARNESS_INSTALL } from '@weavecode/harness';
import type { WeaveServerDeps } from '../server.js';
import { configSurfaceFor, messagingSurfaceFor } from '../../surfaces.js';
import { listGateways } from '../../config/gateways.js';
import { listSharedGateways } from '../../config/shared-gateways.js';
import { readBody, sendJson } from '../http.js';
import { generateToken } from '../auth.js';
import { handleProjectInit } from './project-init.js';
import { MoveValidationError } from '../move.js';
import { readDaemonSettings, resolveWebShell } from '../settings.js';
import {
  closeTerminalsIn,
  defaultProjectOpener,
  readTerminalWorld,
  terminalBackendFor,
} from '../opener.js';
import { purgeProjectPipeline } from '../hook-pipeline.js';
import { hooksRoot } from '../../hooks/mirror.js';
import { projectHarnesses, probeBinVersion, withProjectHarnesses } from '../project-harnesses.js';
import { scheduleBootstrapInjection, spawnHeadlessInstance } from '../session-open.js';
import { getUploadsDir, getHarnessConfigDir } from '../../db/paths.js';
import { PENDING_WT_PREFIX, createSessionWorktree, upsertWorktreeEntry } from '../worktree.js';

/** GET /terminals/visibility 的短 TTL 缓存（桌宠菜单频繁开关不打爆逐窗探测）。 */
let visCountCache: { at: number; value: { visible: number; hidden: number } } | null = null;
const VIS_COUNT_TTL_MS = 15_000;

/** GET /harness-install-status 的短 TTL 缓存：装完 init 后引导卡要能看到「已装」。 */
let installStatusCache: { at: number; value: Promise<unknown> } | null = null;
const INSTALL_STATUS_TTL_MS = 15_000;

/** 项目配置（projects.meta.storage）：存储目录 + 终端窗口行为。 */
export interface ProjectStorage {
  images?: string | null;
  files?: string | null;
  /** 打开/唤出终端窗口后是否顺手系统级隐藏（SW_HIDE）。未设置 = 默认隐藏。 */
  hideWindow?: boolean;
}

/** hideWindow 判据（唯一出处）：未设置 = 默认隐藏（2026-11-13 用户裁决：默认都开）。 */
export function hideWindowOf(storage: ProjectStorage | undefined): boolean {
  return storage?.hideWindow !== false;
}

/**
 * 项目配置 hideWindow：终端窗口落定后系统级隐藏。「打开终端 / new-session /
 * ensureOpen 自动拉起」三处共用；尽力而为，失败静默。
 *
 * 精确通道优先：spawn 落子时已按 HWND 差集认出新窗（见 hideSpawnedWindow），
 * 直接按 HWND 直打——不读窗口标题。标题认窗的病根是宿主 OSC 持续改写标题
 * （spinner / 会话名），加上 cwd 进 mux 枚举有延迟，固定延迟一枪时常打空或认错
 * 窗，表现为「设置过却没藏」时灵时不灵。差集拿不到（复用窗 / legacy start /
 * 认窗超时）才退老路径：延迟一拍枚举 + 标题认窗。
 */
export function scheduleHideWindow(
  deps: WeaveServerDeps,
  projectId: number,
  cwd: string,
  delayMs = 2500,
  /** MCP 建会话强制隐藏（2026-11-13 用户裁决：批量建会话不刷一排窗）。 */
  force = false,
): void {
  const hideWindow =
    force ||
    hideWindowOf(
      (deps.projects.getMeta(projectId) as { storage?: ProjectStorage } | null)?.storage,
    );
  if (!hideWindow) return;
  void (async () => {
    const opener = deps.opener ?? defaultProjectOpener;
    let settings: Awaited<ReturnType<typeof readDaemonSettings>> | null = null;
    try {
      settings = await readDaemonSettings();
      // 精确通道自带轮询（认窗差集要一拍），命中即藏——比固定延迟更早，闪烁更少
      const hideExact = opener.hideSpawnedWindow ?? defaultProjectOpener.hideSpawnedWindow;
      if (hideExact && (await hideExact(cwd, settings.terminal))) return;
    } catch {
      // 精确通道失败 = 退老路径，不算错
    }
    setTimeout(() => {
      void (async () => {
        try {
          const terminal = (settings ?? (await readDaemonSettings())).terminal;
          const list = opener.listTerminals ?? defaultProjectOpener.listTerminals!;
          const targets = await list(cwd, terminal);
          const setVis = opener.setTerminalVisibility ?? defaultProjectOpener.setTerminalVisibility;
          if (targets[0] && setVis) {
            await setVis(cwd, targets[0].id, 'hide', terminal);
          }
        } catch {
          // 尽力而为：藏不成就保持可见
        }
      })();
    }, delayMs);
  })();
}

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
  project: { id: number; name: string; path: string },
  opts: {
    harness?: Harness;
    worktree?: boolean;
    target?: string;
    title?: string;
    /** MCP/联邦链建的会话强制隐藏（调用方不在终端跟前）。 */
    viaMcp?: boolean;
    /** headless（B4）：Runtime Host 持 PTY 不开外部终端窗（Agent Runtime 域）。 */
    executionMode?: 'headless';
  },
): Promise<{ ok: true; command: string; cwd: string; worktree?: string; instanceId?: string } | { ok: false; status: number; error: string }> {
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
      const spawned = await spawnHeadlessInstance(
        deps,
        { projectId: project.id, harness: picked!.id },
        {
          command: spec.bin,
          args: preId
            ? [...(spec.launchArgs ?? []), ...launchFlags, ...spec.openArgs!(preId)]
            : [...(spec.launchArgs ?? []), ...launchFlags],
          cwd,
          launchEnv: spec.launchEnv ? await spec.launchEnv() : undefined,
          resolvedCommand: spec.resolveBin?.() ?? undefined,
        },
      );
      if (!spawned.ok) return spawned;
      if (preId) deps.agentInstances?.bindSession(spawned.instanceId, preId);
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
      return { ok: true, command: spawnedArgv.join(' '), cwd, instanceId: spawned.instanceId };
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
 * 项目域路由：目录/终端打开、关终端、唤出终端、新会话、归档/恢复、排序、
 * pane/终端枚举、终端角标。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleProjectRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // --- open a project directory in the file manager or a terminal ---
  const openMatch = pathname.match(/^\/projects\/(\d+)\/open$/);
  if (openMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(openMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { target?: string };
    try {
      body = JSON.parse(await readBody(req)) as { target?: string };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (body.target !== 'explorer' && body.target !== 'terminal') {
      sendJson(res, 400, { error: 'Invalid "target" (explorer|terminal)' });
      return true;
    }
    const opener = deps.opener ?? defaultProjectOpener;
    try {
      const stat = await fs.promises.stat(project.path);
      if (!stat.isDirectory()) throw new Error(`Not a directory: ${project.path}`);
      if (body.target === 'explorer') {
        await opener.openExplorer(project.path);
      } else {
        const settings = await readDaemonSettings();
        // Web 终端预设：「在终端中打开」= 在 Runtime Host 里起一个 headless
        // shell 实例（PTY 落在项目路径），回 instanceId 给前端 attach——不开外部
        // 终端窗。host 缺席（旧 daemon/未启用）如实 501——**明确失败**，不静默
        // 回落外部终端（预设口径就是 headless，回落会把窗开到用户没选的地方）。
        // 已有活的 shell（收起后重进/连点）：接回同一个实例，不每次开无主 shell。
        if (settings.terminal.preset === 'web') {
          const live = deps.agentInstances?.liveShellOf(project.id) ?? null;
          if (live) {
            sendJson(res, 200, {
              ok: true,
              target: body.target,
              path: project.path,
              instanceId: live.id,
              reused: true,
            });
            return true;
          }
          const shell = resolveWebShell(settings.terminal.webShell);
          // 裸 shell 实例（非 harness 会话）：同一执行核，id 前缀 wvt、不带
          // WEAVE_RUNTIME_HEADLESS（headless 标记是 harness 会话的归因语义）。
          const spawned = await spawnHeadlessInstance(
            deps,
            { projectId: project.id, harness: 'shell' },
            {
              command: shell.command,
              args: shell.args,
              cwd: project.path,
              instanceId: `wvt-${crypto.randomUUID().slice(0, 12)}`,
              headlessEnv: false,
            },
          );
          if (spawned.ok) {
            sendJson(res, 200, {
              ok: true,
              target: body.target,
              path: project.path,
              instanceId: spawned.instanceId,
            });
          } else {
            sendJson(res, spawned.status, { error: spawned.error });
          }
          return true;
        }
        await opener.openTerminal(project.path, settings.terminal);
        // 项目配置 hideWindow：开完顺手系统级隐藏（延迟一拍——窗要起来才藏得着）。
        scheduleHideWindow(deps, project.id, project.path);
        // 角标对账：新窗 pane 的 cwd 上报有一拍延迟，立即探也看不到增量——
        // 600ms 后对一次账（原先由前端 setTimeout 拉 GET，改服务端自对账）。
        setTimeout(() => void deps.terminalRefresher?.refreshNow(), 600);
      }
      sendJson(res, 200, { ok: true, target: body.target, path: project.path });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Open failed' });
    }
    return true;
  }

  // --- close this project's open terminals (project card "关闭终端") ---
  // 只关 body.paneIds 清单里的 pane（用户在多选弹窗里勾的那些）——**不提供一口气
  // 全关**。命中判据仍是 pane 的 cwd **恰为**项目目录（与「终端」角标同一条，不含
  // 子目录）：窗口里别的 cwd 的 pane 不动（不替用户关掉顺手开着的别的活）。
  // 关完角标自己掉——与 /open 同口径，600ms 后对一次账。
  const closeTermMatch = pathname.match(/^\/projects\/(\d+)\/close-terminal$/);
  if (closeTermMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(closeTermMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { paneIds?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || '{}') as { paneIds?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (
      !Array.isArray(body.paneIds) ||
      body.paneIds.length === 0 ||
      body.paneIds.some((id) => typeof id !== 'string')
    ) {
      sendJson(res, 400, { error: 'paneIds must be a non-empty array of strings' });
      return true;
    }
    const opener = deps.opener ?? defaultProjectOpener;
    const settings = await readDaemonSettings();
    try {
      const close = opener.closeTerminals ?? closeTerminalsIn;
      const closed = await close(project.path, settings.terminal, body.paneIds as string[]);
      // 关 pane 是即时事实（不像开窗要等 cwd 上报）：缓存已在 closeTerminalsIn 里
      // 作废，短延一拍只是给 wezterm 自己的 pane 表收敛留余地。
      setTimeout(() => void deps.terminalRefresher?.refreshNow(), 200);
      sendJson(res, 200, { ok: true, closed });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Close failed' });
    }
    return true;
  }

  // --- 唤出这个项目的某个已开终端（项目卡终端弹层：点卡片 = 切到前台）---
  // targetId 取自 GET /projects/:id/terminals（不透明，表示法归后端）；项目不存在
  // 404、id 缺失 400，唤不醒（pane/tab 已关、preset 无通道）一律 409 带原文。
  const focusTermMatch = pathname.match(/^\/projects\/(\d+)\/focus-terminal$/);
  if (focusTermMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(focusTermMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { targetId?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || '{}') as { targetId?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.targetId !== 'string' || !body.targetId) {
      sendJson(res, 400, { error: 'targetId must be a non-empty string' });
      return true;
    }
    const opener = deps.opener ?? defaultProjectOpener;
    const settings = await readDaemonSettings();
    try {
      const focus = opener.focusTerminal ?? defaultProjectOpener.focusTerminal!;
      await focus(project.path, body.targetId, settings.terminal);
      sendJson(res, 200, { ok: true, targetId: body.targetId });
    } catch (e) {
      sendJson(res, 409, { error: e instanceof Error ? e.message : 'Cannot focus terminal' });
    }
    return true;
  }

  // --- 系统级隐藏/恢复该项目的某个已开终端窗口（终端弹层的「隐藏/显示」切换）---
  // SW_HIDE 比最小化深一级：任务栏与 Alt+Tab 都消失，weave 是唯一找回入口，故
  // 切换响应里带**切换后实况可见性**（前端就地摆态）。项目不存在 404、targetId
  // 缺失 400、preset 无通道/窗已不在 409 带原文。GET = 只查实况（拿不到 null）。
  const visMatch = pathname.match(/^\/projects\/(\d+)\/terminal-visibility$/);
  if (visMatch) {
    const project = deps.projects.getById(Number(visMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { targetId?: unknown; visibility?: unknown } = {};
    if (req.method === 'POST') {
      try {
        body = JSON.parse((await readBody(req)) || '{}') as typeof body;
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (typeof body.targetId !== 'string' || !body.targetId) {
        sendJson(res, 400, { error: 'targetId must be a non-empty string' });
        return true;
      }
      if (body.visibility !== 'hide' && body.visibility !== 'show') {
        sendJson(res, 400, { error: "visibility must be 'hide' or 'show'" });
        return true;
      }
    } else if (req.method !== 'GET') {
      return false;
    }
    const opener = deps.opener ?? defaultProjectOpener;
    const settings = await readDaemonSettings();
    if (req.method === 'POST') {
      const setVis = opener.setTerminalVisibility ?? defaultProjectOpener.setTerminalVisibility;
      if (!setVis) {
        sendJson(res, 409, { error: 'Terminal preset has no window visibility channel' });
        return true;
      }
      try {
        const r = await setVis(project.path, body.targetId as string, body.visibility as 'hide' | 'show', settings.terminal);
        // 窗口世界变了（可见性进角标的 hidden 半边）：踢一拍对账，别让前端等 30s 周期。
        setTimeout(() => void deps.terminalRefresher?.refreshNow(), 600);
        sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        sendJson(res, 409, { error: e instanceof Error ? e.message : 'Cannot change window visibility' });
      }
      return true;
    }
    // GET：targetId 走 query（GET 不带 body）
    const targetId = new URL(req.url ?? '', 'http://x').searchParams.get('targetId');
    if (!targetId) {
      sendJson(res, 400, { error: 'targetId query param is required' });
      return true;
    }
    const getVis = opener.terminalVisibility ?? defaultProjectOpener.terminalVisibility;
    const visibility = getVis ? await getVis(project.path, targetId, settings.terminal) : null;
    sendJson(res, 200, { visibility });
    return true;
  }

  // --- start a new session in this project's terminal ---
  // POST /projects/:id/new-session — 落进本项目的终端：命令 = harness 裸 bin（新会话，
  // 不带 resume 参数——`openArgs` 才是 resume），落点由终端后端的复用逻辑决定
  // （同项目目录的既有 pane 分屏 → 没有就新窗口；wezterm 连实例都没开则后端报因）。
  // **不要求「本项目已打开终端」**：没有就自己开一个，新建会话不靠先手动开终端。
  const newSessionMatch = pathname.match(/^\/projects\/(\d+)\/new-session$/);
  if (newSessionMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(newSessionMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { harness?: unknown; worktree?: unknown; target?: unknown; title?: unknown; __viaMcp?: unknown; executionMode?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || '{}') as { harness?: unknown; executionMode?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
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
    // 起哪个 harness = 项目 init 选择结果里的；请求体指定则用它。未接入的不许起
    // （不替用户跨配置起会话）；能起 = resume 槽有裸 bin 且宿主版本够
    // （canStartSession，版本闸见 project-harnesses），都不行 → 501。
    if (body.harness !== undefined && !isHarness(body.harness)) {
      sendJson(res, 400, { error: 'Invalid "harness"' });
      return true;
    }
    const result = await startSessionInProject(deps, project, {
      harness: body.harness as Harness | undefined,
      worktree: body.worktree === true,
      target: body.target as string | undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      viaMcp: body.__viaMcp === true,
      executionMode: body.executionMode === 'headless' ? 'headless' : undefined,
    });
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/projects' && req.method === 'GET') {
    sendJson(res, 200, {
      projects: await withProjectHarnesses(deps.projects.list(), deps.harnesses),
    });
    return true;
  }

  // POST /projects — dashboard 注册项目（首启引导卡的「接项目」）：与 CLI init
  // 同一份仓储层（RPG provisioning 先例），幂等复用原 token；token 落
  // `<dir>/.weave/token` 供 hook 上报（registerProject 的同款语义）。
  if (pathname === '/projects' && req.method === 'POST') {
    let body: { path?: string };
    try {
      body = JSON.parse(await readBody(req)) as { path?: string };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.path !== 'string' || !path.isAbsolute(body.path)) {
      sendJson(res, 400, { error: 'Invalid "path" (absolute path required)' });
      return true;
    }
    try {
      const stat = await fs.promises.stat(body.path);
      if (!stat.isDirectory()) throw new Error(`Not a directory: ${body.path}`);
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Path not accessible' });
      return true;
    }
    const existing = deps.projects.getByPath(body.path);
    const row = deps.projects.register({
      path: body.path,
      name: path.basename(body.path),
      token: existing?.token ?? generateToken(),
      source: 'dashboard',
    });
    try {
      fs.mkdirSync(path.join(row.path, '.weave'), { recursive: true });
      fs.writeFileSync(path.join(row.path, '.weave', 'token'), row.token + '\n', {
        encoding: 'utf-8',
        mode: 0o600,
      });
    } catch {
      // token 落盘失败不拦注册（hook 上报晚一拍再补）
    }
    sendJson(res, 200, {
      project: (await withProjectHarnesses([row], deps.harnesses))[0],
    });
    return true;
  }

  // GET /harness-install-status — 机器级 harness 安装态（首启引导卡展示
  // 「这台机器装没装 claude/codex」）。与项目行内的 600s 版本 promise 缓存
  // 分开：这里短 TTL（装完 init 后回卡上能很快看到已装）。authProbe 槽缺席
  // 的 harness auth 恒 null（该 harness 无认证闸，引导卡不显示认证行）。
  if (pathname === '/harness-install-status' && req.method === 'GET') {
    if (!installStatusCache || Date.now() - installStatusCache.at >= INSTALL_STATUS_TTL_MS) {
      const value = Promise.all(
        HARNESS_KEYS.map(async (h) => {
          // bin 走 resolveBin 面（daemon 冻结 PATH，后装宿主裸名探不到会误判未安装）
          const spec = HARNESS_DRIVERS[h].resume;
          const bin = (spec?.resolveBin?.() ?? spec?.bin) || null;
          const version = bin ? await probeBinVersion(bin) : null;
          const probe = HARNESS_DRIVERS[h].authProbe;
          const auth = probe
            ? await probe.probe({ homedir: os.homedir() }).catch(() => ({ state: 'unknown' as const }))
            : null;
          return { harness: h, installed: version !== null, version, auth };
        }),
      );
      installStatusCache = { at: Date.now(), value };
    }
    sendJson(res, 200, { status: await installStatusCache.value });
    return true;
  }

  // GET /harness-setup-steps — 配置页四步（安装 → 登录与网关 → 模型 → 通用配置）。
  // 步骤清单与状态全按能力面派生（安装命令/官网归 HARNESS_INSTALL、认证态归
  // authProbe、网关键形归 config.gateway、模型键位归 config.modelSetting），状态
  // 即时探测、不落进度账（重启/换机天然正确）。web 是一份通用步骤条，不写 harness 名。
  if (pathname === '/harness-setup-steps' && req.method === 'GET') {
    const url = new URL(req.url ?? '', 'http://x');
    const harness = url.searchParams.get('harness');
    if (!isHarness(harness)) {
      sendJson(res, 400, { error: 'Unknown harness' });
      return true;
    }
    // 项目视图带 projectId：网关/模型步的落档与读取切到项目上下文（仅支持
    // 项目级覆盖的 harness 生效，见 gateway.projectFile / modelSetting.projectFile）。
    const projectIdRaw = url.searchParams.get('projectId');
    const projectIdNum = projectIdRaw != null && Number.isInteger(Number(projectIdRaw)) && Number(projectIdRaw) > 0
      ? Number(projectIdRaw)
      : null;
    const projectRow = projectIdNum != null ? deps.projects.getById(projectIdNum) : null;
    const projectCtx =
      projectRow != null
        ? { projectPath: projectRow.path, projectId: projectRow.id, homedir: os.homedir() }
        : null;
    const spec = HARNESS_DRIVERS[harness].resume;
    const bin = (spec?.resolveBin?.() ?? spec?.bin) || null;
    const version = bin ? await probeBinVersion(bin) : null;
    const installed = version !== null;
    const root = getHarnessConfigDir();
    const surface = configSurfaceFor(harness);
    const install = HARNESS_INSTALL[harness];
    const steps: Array<Record<string, unknown>> = [];

    // ① 安装：装没装 + 官方安装命令与官网（安装知识归 harness 包，web 零分支）。
    steps.push({
      id: 'install',
      state: installed ? 'ok' : 'pending',
      version,
      install: { command: install.command, website: install.website },
    });

    // ② 登录与网关：官方认证（authProbe）与自定义网关（config.gateway）合一步。
    const probe = HARNESS_DRIVERS[harness].authProbe;
    const auth = probe
      ? await probe
          .probe({ homedir: os.homedir() })
          .catch(() => ({ state: 'unknown' as const, detail: undefined, reason: undefined, viaGateway: undefined }))
      : null;
    const authPart = probe
      ? {
          // probe 三态里 unknown = 探不到（如实 unsupported，不猜）；none = 待完成
          state: auth!.state === 'ok' ? 'ok' : auth!.state === 'none' ? 'pending' : 'unsupported',
          detail: auth?.detail ?? null,
          reason: auth?.reason ?? null,
          loginCommand: probe.loginCommand ?? null,
          viaGateway: auth?.viaGateway ?? null,
        }
      : null;
    let gatewayPart: Record<string, unknown> | null = null;
    if (surface?.gateway) {
      // 网关步读档：项目视图且面支持项目级 → 读项目档（claude 项目覆盖优先），
      // 否则读用户级档；`user` 段恒给全局态（项目视图只读展示）。
      const gwFile = surface.gateway.file;
      const projGwFile = surface.gateway.projectFile ?? null;
      const readGwFile =
        projectCtx != null && projGwFile != null ? projGwFile : gwFile;
      const readCtx: { projectPath: string | null; homedir: string } =
        readGwFile === gwFile
          ? { projectPath: null, homedir: os.homedir() }
          : { projectPath: projectCtx!.projectPath, homedir: os.homedir() };
      let gwState: 'ok' | 'pending' = 'pending';
      let gwDetail: string | null = null;
      let gateways: Array<{ id: string; name: string; baseUrl: string; model: string | null; models: Array<{ id: string; name?: string; tier?: string }> | null; active: boolean }> = [];
      // 反向识别：现行自定义网关（表单预填；键形归面）
      let gwCurrent: Record<string, unknown> | null = null;
      let userGw: Record<string, unknown> | null = null;
      try {
        const values = await surface.read(readGwFile, readCtx);
        const judged = surface.gateway.configured(values);
        gwState = judged.state;
        gwDetail = judged.detail ?? null;
        gwCurrent = surface.gateway.current?.(values) ?? null;
        if (readGwFile !== gwFile) {
          const userValues = await surface.read(gwFile, { projectPath: null, homedir: os.homedir() });
          userGw = {
            state: surface.gateway.configured(userValues).state,
            current: surface.gateway.current?.(userValues) ?? null,
          };
        }
        const store = await listGateways(root, harness);
        gateways = store.gateways.map((g) => ({
          id: g.id,
          name: g.name,
          baseUrl: g.baseUrl,
          model: g.model ?? null,
          models: g.models ?? null,
          active: g.id === store.activeId,
        }));
      } catch {
        gwState = 'pending';
      }
      gatewayPart = {
        state: gwState,
        detail: gwDetail,
        file: gwFile,
        projectFile: projGwFile,
        wireFormats: surface.gateway.wireFormats,
        defaultWireFormat: surface.gateway.defaultWireFormat,
        // 档案清单的多模型词表随步下发（web 逐面渲染，不写 harness 名）
        modelSlots: surface.gateway.modelSlots ?? null,
        modelFields: surface.gateway.modelFields ?? null,
        singleModelField: surface.gateway.singleModelField ?? false,
        gateways,
        current: gwCurrent,
        // 通用网关表（跨 harness 共享，配置时采集——不运行时抽取）：小下拉框代入候选
        shared: await listSharedGateways(root),
        ...(userGw != null ? { user: userGw } : {}),
      };
    }
    steps.push({
      id: 'authGateway',
      // 两条认证路任一通 = 该步完成；两面都缺 = 该 harness 无此概念。
      state:
        (authPart?.state === 'ok' || gatewayPart?.state === 'ok') ? 'ok'
        : (!probe && !surface?.gateway) ? 'unsupported'
        : 'pending',
      auth: authPart,
      gateway: gatewayPart,
    });

    // ③ 模型：配置文件里模型键已设 = 完成；键位（档+点号路径+清单档）归面，不自拼。
    // 项目视图且面有 projectFile → 读写项目档（项目级覆盖全局）。
    if (surface?.modelSetting) {
      const ms = surface.modelSetting;
      const msFile = projectCtx != null && ms.projectFile != null ? ms.projectFile : ms.file;
      const msCtx: { projectPath: string | null; homedir: string } =
        msFile !== ms.file
          ? { projectPath: projectCtx!.projectPath, homedir: os.homedir() }
          : { projectPath: null, homedir: os.homedir() };
      let current: string | null = null;
      try {
        const values = await surface.read(msFile, msCtx);
        const segments = ms.key.split('.');
        let v: unknown = values;
        for (const seg of segments) {
          v =
            typeof v === 'object' && v !== null && !Array.isArray(v)
              ? (v as Record<string, unknown>)[seg]
              : undefined;
          if (v === undefined) break;
        }
        if (typeof v === 'string' && v) current = v;
      } catch {
        /* 文件读不到 = 未设置 */
      }
      // 数据源优先级（2026-12-08 裁决「步③档案清单优先」）：全局视图 + active 档案
      // 有清单 → 直接下发（web 不再每次现场拉）；项目视图不吃（activeId 全局单值）。
      let gatewayId: string | null = null;
      let gatewayModels: Array<{ id: string; name?: string; tier?: string }> | null = null;
      let source: 'gateway' | 'fetch' = 'fetch';
      if (projectCtx == null) {
        try {
          const store = await listGateways(root, harness);
          const activeEntry = store.gateways.find((g) => g.id === store.activeId) ?? null;
          if (activeEntry?.models && activeEntry.models.length > 0) {
            gatewayId = activeEntry.id;
            gatewayModels = activeEntry.models;
            source = 'gateway';
          }
        } catch {
          /* 档案读不到 = 回退现场拉取 */
        }
      }
      steps.push({
        id: 'models',
        state: current ? 'ok' : 'pending',
        file: msFile,
        modelKey: ms.key,
        listFile: ms.listFile ?? ms.file,
        current,
        gatewayId,
        gatewayModels,
        source,
      });
    } else {
      steps.push({ id: 'models', state: 'unsupported', detail: null });
    }

    // ④ 通用配置：有 config 面 = 可管理（管理落点，不是里程碑）。
    steps.push({ id: 'general', state: surface ? 'ok' : 'unsupported' });

    sendJson(res, 200, { harness, steps });
    return true;
  }

  // GET /projects/:id/agent-instances — headless 实例清单（B4 终端视图的入口）。
  const instancesMatch = pathname.match(/^\/projects\/(\d+)\/agent-instances$/);
  if (instancesMatch && req.method === 'GET') {
    if (!deps.agentInstances) {
      sendJson(res, 200, { instances: [] });
      return true;
    }
    const rows = deps.agentInstances.listByProject(Number(instancesMatch[1]));
    sendJson(res, 200, {
      instances: rows.map((r) => ({
        id: r.id,
        harness: r.harness,
        status: r.status,
        harnessSessionId: r.harnessSessionId ?? null,
        workingDirectory: r.workingDirectory,
        command: r.command,
        createdAt: r.createdAt,
        startedAt: r.startedAt ?? null,
        exitedAt: r.exitedAt ?? null,
        exitCode: r.exitCode ?? null,
        errorMessage: r.errorMessage ?? null,
      })),
    });
    return true;
  }

  // POST /projects/:id/agent-instances/close — 关掉用户点名的 headless 实例
  // （项目卡终端弹层里 Runtime Host 卡片右上角那枚 X）。温和终止：经 supervisor
  // 的 instance.kill（Host 里 PTY kill），落库由事件泵跟随；Host 缺席/实例不活
  // 409 带原文。只关 instanceIds 清单里的——不提供一口气全关。
  const instCloseMatch = pathname.match(/^\/projects\/(\d+)\/agent-instances\/close$/);
  if (instCloseMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(instCloseMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { instanceIds?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || '{}') as { instanceIds?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (
      !Array.isArray(body.instanceIds) ||
      body.instanceIds.length === 0 ||
      body.instanceIds.some((id) => typeof id !== 'string')
    ) {
      sendJson(res, 400, { error: 'instanceIds must be a non-empty array of strings' });
      return true;
    }
    if (!deps.runtimeSupervisor) {
      sendJson(res, 501, { error: 'Runtime host is not available (daemon too old or disabled)' });
      return true;
    }
    // 只认本项目名下还活的实例（exited/failed/别项目的 id 一律拒）——绝不越清单杀。
    const ids = body.instanceIds as string[];
    const owned = new Set(
      deps
        .agentInstances!.listByProject(project.id)
        .filter((r) => r.status === 'running' || r.status === 'starting')
        .map((r) => r.id),
    );
    const targets = ids.filter((id) => owned.has(id));
    if (targets.length === 0) {
      sendJson(res, 409, { error: 'No live instance matches the requested ids' });
      return true;
    }
    try {
      for (const id of targets) {
        await deps.runtimeSupervisor.killInstance(id);
      }
      sendJson(res, 200, { ok: true, killed: targets });
    } catch (e) {
      sendJson(res, 409, { error: e instanceof Error ? e.message : 'Kill failed' });
    }
    return true;
  }

  // POST /projects/:id/init — dashboard 触发重跑 `weave init`（子进程跑 CLI，
  // 隔离 CLI 的 process.exit；实现归 project-init.ts 一处）。
  const initMatch = pathname.match(/^\/projects\/(\d+)\/init$/);
  if (initMatch && req.method === 'POST') {
    return handleProjectInit(req, res, Number(initMatch[1]), deps);
  }

  // --- 项目迁移（复制语义）：move 引擎在 daemon 装配，进度走轮询 ---
  // POST /projects/:id/move — 起约（validate 失败 400 同步回，起跑后 200）。
  if (pathname.match(/^\/projects\/\d+\/move$/) && req.method === 'POST') {
    const engine = deps.moveEngine;
    if (!engine) {
      sendJson(res, 503, { error: 'Move engine not configured' });
      return true;
    }
    const id = Number(pathname.match(/^\/projects\/(\d+)\/move$/)![1]);
    const project = deps.projects.getById(id);
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    let body: { targetPath?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.targetPath !== 'string' || !path.isAbsolute(body.targetPath)) {
      sendJson(res, 400, { error: 'Invalid "targetPath" (absolute path required)' });
      return true;
    }
    if (engine.status.running) {
      sendJson(res, 409, { error: 'A move is already running' });
      return true;
    }
    try {
      // 先同步起跑（validate 在 run 开头同步段），错误当场回 400；复制阶段
      // 异步走，进度/结果前端轮询 status。
      const runPromise = engine.run(project, body.targetPath).catch(() => {});
      // validate 是 run 内第一段同步代码，await 一拍即可拿到同步抛出
      await Promise.resolve();
      await runPromise;
      sendJson(res, 200, { ok: true, status: engine.status });
    } catch (e) {
      if (e instanceof MoveValidationError) {
        sendJson(res, 400, { error: e.message });
      } else {
        sendJson(res, 500, { error: e instanceof Error ? e.message : 'Move failed' });
      }
    }
    return true;
  }

  // GET /projects/move/status — 迁移引擎状态（前端 1s 轮询）。
  if (pathname === '/projects/move/status' && req.method === 'GET') {
    if (!deps.moveEngine) {
      sendJson(res, 503, { error: 'Move engine not configured' });
      return true;
    }
    sendJson(res, 200, { status: deps.moveEngine.status });
    return true;
  }

  // POST /projects/move/cancel — 请求取消（复制循环下一块生效；成功与否看 status）。
  if (pathname === '/projects/move/cancel' && req.method === 'POST') {
    deps.moveEngine?.requestCancel();
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /projects/move/discard-old — 迁移完成后用户确认删旧目录：校验该 path
  // 不再是任何注册项目、归一后非根/非家目录，fs.rm -rf。
  if (pathname === '/projects/move/discard-old' && req.method === 'POST') {
    let body: { path?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (typeof body.path !== 'string') {
      sendJson(res, 400, { error: 'Invalid "path"' });
      return true;
    }
    const target = path.resolve(body.path);
    const home = path.resolve(
      process.env.USERPROFILE ?? process.env.HOME ?? path.parse(target).root,
    );
    if (target === path.parse(target).root || target === home) {
      sendJson(res, 400, { error: 'Refusing to delete root or home directory' });
      return true;
    }
    if (deps.projects.list().some((p) => path.resolve(p.path) === target)) {
      sendJson(res, 409, { error: 'Path is still a registered project' });
      return true;
    }
    try {
      await fs.promises.rm(target, { recursive: true, force: false });
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 500, {
        error: e instanceof Error ? e.message : 'Failed to delete old directory',
      });
    }
    return true;
  }

  // GET /projects/archived — 归档面数据（仅基础信息；历史会话已在归档时清空）。
  if (pathname === '/projects/archived' && req.method === 'GET') {
    sendJson(res, 200, {
      projects: await withProjectHarnesses(deps.projects.listArchived(), deps.harnesses),
    });
    return true;
  }

  // POST /projects/:id/archive — 归档：清空历史会话（派发→事件→会话行，顺序
  // 保证派发子查询还能圈到行）+ 焚毁管道文件（inbox/mirror/outbox，hook 侧
  // 镜像即刻消失）。项目行只留基础信息（archived_at 标记）；各消费面
  // （watch/mirror/inbox/同步）按「活跃项目」口径自动跳过，无需逐处剔除。
  // watcher 由 watch.reconcile 立即收掉（不等 5s 周期）。
  const archiveMatch = pathname.match(/^\/projects\/(\d+)\/archive$/);
  if (archiveMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(archiveMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    // 超级代理项目（上帝 = coordinator）不可归档（2026-11-11 用户裁决）：
    // 功能随 weave 版本更新，归档会焚毁会话与消费面。
    if (project.superagent) {
      sendJson(res, 409, { error: 'Superagent project cannot be archived' });
      return true;
    }
    if (project.archivedAt) {
      sendJson(res, 200, {
        project,
        purged: { events: 0, dispatches: 0, sessions: 0, messages: 0 },
      });
      return true; // 幂等：重复归档不动已清空的数据
    }
    const dispatches = deps.hookDispatches?.deleteByProject(project.id) ?? 0;
    const events = deps.hookEvents?.deleteByProject(project.id) ?? 0;
    // 事件清完（event_images 级联删）再回收孤儿上传件
    deps.uploads?.pruneUnreferenced();
    // 消息域先于会话行清（内存态按会话→项目归属圈；队列行按会话清）；订阅/编排同形
    // （编排按项目会话集圈「任一步目标」行，同样必须在会话行删除前执行）
    const messages = deps.messageDeliverer?.forgetProject(project.id) ?? 0;
    deps.sessionWatches?.deleteByProject(project.id);
    deps.orchestrations?.deleteByProject(project.id);
    deps.orchestrationRuns?.clear('all', project.id);
    // 会话扩展点级联：绑定先删（执行行按 binding_id 引用它），再清执行行
    deps.extensionBindings?.deleteByProject(project.id);
    deps.extensionExecutions?.deleteByProject(project.id);
    deps.sideQuestions?.repo.deleteByProject(project.id);
    const sessions = deps.hookSessions?.removeByProject(project.id) ?? 0;
    deps.projects.setArchived(project.id, true);
    purgeProjectPipeline(deps.hooksDir ?? hooksRoot(), project.token);
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, {
      project: deps.projects.getById(project.id),
      purged: { events, dispatches, sessions, messages },
    });
    return true;
  }

  // POST /projects/:id/restore — 恢复：翻转归档位，重写注入镜像，watcher 由
  // reconcile 立即拉起（会话历史不回来——归档是删除不是暂停）。
  const restoreMatch = pathname.match(/^\/projects\/(\d+)\/restore$/);
  if (restoreMatch && req.method === 'POST') {
    const project = deps.projects.getById(Number(restoreMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!project.archivedAt) {
      sendJson(res, 200, { project });
      return true; // 幂等：活跃项目的恢复是 no-op
    }
    deps.projects.setArchived(project.id, false);
    deps.hookMirror?.syncProject(project.id);
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { project: deps.projects.getById(project.id) });
    return true;
  }

  // DELETE /projects/:id — 永久删除：仅归档项目可删（活跃项目须先归档走既有
  // 清空链路）。数据在归档时已清空，这里只剩焚毁管道残留 + 删项目行。
  const deleteMatch = pathname.match(/^\/projects\/(\d+)$/);
  if (deleteMatch && req.method === 'DELETE') {
    const project = deps.projects.getById(Number(deleteMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (!project.archivedAt) {
      sendJson(res, 409, { error: 'Project must be archived before deletion' });
      return true;
    }
    purgeProjectPipeline(deps.hooksDir ?? hooksRoot(), project.token);
    deps.projects.remove(project.id);
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /projects/delete-batch — 批量永久删除：逐条走与单删同一闸（不存在跳过、
  // 未归档 409）。全部通过才动手（一票未归档即整体拒绝，不删一半）。
  if (pathname === '/projects/delete-batch' && req.method === 'POST') {
    let body: { ids?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { ids?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!Array.isArray(body.ids) || !body.ids.every((id) => Number.isInteger(id))) {
      sendJson(res, 400, { error: 'Invalid "ids" (integer array expected)' });
      return true;
    }
    const ids = body.ids as number[];
    const rows = ids.map((id) => deps.projects.getById(id));
    if (rows.some((r, i) => !r && ids[i] !== undefined)) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    if (rows.some((r) => r && !r.archivedAt)) {
      sendJson(res, 409, { error: 'Project must be archived before deletion' });
      return true;
    }
    let deleted = 0;
    for (const row of rows) {
      if (!row) continue;
      purgeProjectPipeline(deps.hooksDir ?? hooksRoot(), row.token);
      deps.projects.remove(row.id);
      deleted += 1;
    }
    deps.watch?.reconcile();
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { ok: true, deleted });
    return true;
  }

  // PUT /projects/order — dashboard 拖动排序持久化：payload = 完整目标顺序
  // （id 全量列表），repo 事务内全清重排，幂等。
  if (pathname === '/projects/order' && req.method === 'PUT') {
    let body: { ids?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as { ids?: unknown };
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (!Array.isArray(body.ids) || !body.ids.every((id) => Number.isInteger(id))) {
      sendJson(res, 400, { error: 'Invalid "ids" (integer array expected)' });
      return true;
    }
    deps.projects.setOrder(body.ids as number[]);
    deps.dataBus?.emit({ key: 'projects' });
    sendJson(res, 200, { projects: deps.projects.list() });
    return true;
  }

  // GET /projects/:id/panes — 项目关终端多选弹窗的数据面：本项目名下可关的 pane
  // （cwd 恰为项目目录；窗口里别的目录的 pane 不进来）。枚举不到却计数说有 = 这个
  // preset 关不了远程 pane（wt 只数不关）→ 如实 409，不给空表装作「没有终端」。
  const panesMatch = pathname.match(/^\/projects\/(\d+)\/panes$/);
  if (panesMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(panesMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const settings = await readDaemonSettings();
    const list = deps.opener?.listPanes ?? defaultProjectOpener.listPanes!;
    try {
      sendJson(res, 200, { projectId: project.id, panes: await list(project.path, settings.terminal) });
    } catch (e) {
      sendJson(res, 409, { error: e instanceof Error ? e.message : 'Cannot list panes' });
    }
    return true;
  }

  // GET /projects/:id/terminals — 会话终端「选哪个终端」弹窗的数据面：
  // 按最近活跃排序的可附加目标（窗口内的 tab）。枚举能力归后端——非 enumerable
  // 的 preset 无枚举通道 → 空表。`?all=1`（opt-in）：别的项目的 tab 也进候选
  // （跨项目分屏落点用），本项目的照旧排前。
  const terminalsMatch = pathname.match(/^\/projects\/(\d+)\/terminals$/);
  if (terminalsMatch && req.method === 'GET') {
    const project = deps.projects.getById(Number(terminalsMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const settings = await readDaemonSettings();
    const list = deps.opener?.listTerminals ?? defaultProjectOpener.listTerminals!;
    const includeForeign = new URL(req.url ?? '', 'http://x').searchParams.get('all') === '1';
    const terminals = terminalBackendFor(settings.terminal).enumerable
      ? await list(project.path, settings.terminal, includeForeign)
      : [];
    sendJson(res, 200, { projectId: project.id, terminals });
    return true;
  }

  // GET /terminals/counts — 项目卡「终端」角标：每项目已打开的终端数，单位 =
  // 该后端的可见屏幕（wezterm = tab，与「选哪个终端」弹窗的选项同一口径），
  // 不是分屏 pane、也不是会话数；枚举能力见 countOpenTerminals。
  // 陈旧值先给、后台对账：探测 = 每存活 socket spawn 一次 `wezterm cli`（实测
  // ~200ms），不该让响应等它；增量经 push 帧到达，正常消费方（SSE 客户端）
  // 不需要再打这枪。未接刷新器（测试注入缝）才现探。
  if (pathname === '/terminals/counts' && req.method === 'GET') {
    // headless 实例的计数判据单点 = 仓库（liveHeadlessCounts），且**在快照层**
    // 并入（start.ts / dev-entry.ts 同一份）——GET 只读快照，与 30s 角标天然
    // 同账；不在这里再叠一次（会双计）。
    if (deps.terminalRefresher) {
      sendJson(res, 200, {
        counts: deps.terminalRefresher.lastSnapshot?.counts ?? {},
        hidden: deps.terminalRefresher.lastSnapshot?.hidden ?? {},
      });
      void deps.terminalRefresher.tick(true);
    } else {
      const projects = deps.projects.list();
      const liveCounts = deps.agentInstances?.liveHeadlessCounts() ?? {};
      const counts: Record<number, number> = {};
      // 注入缝优先（测试/自定义 opener）：真实后端枚举是兜底，不能越过注入的
      // countTerminals 自己去探（测试机可能真跑着 wezterm）。
      const countInjected = deps.opener?.countTerminals;
      const byPath = countInjected
        ? await countInjected(projects.map((p) => p.path), await readDaemonSettings().then((s) => s.terminal))
        : null;
      if (byPath) {
        for (const p of projects) counts[p.id] = (byPath.get(p.path) ?? 0) + (liveCounts[p.id] ?? 0);
        sendJson(res, 200, { counts, hidden: {} });
      } else {
        const world = await readTerminalWorld(projects);
        for (const p of projects) {
          const n = (world.counts[p.id] ?? 0) + (liveCounts[p.id] ?? 0);
          if (n > 0) counts[p.id] = n;
        }
        sendJson(res, 200, { counts, hidden: world.hidden });
      }
    }
    return true;
  }

  // GET /terminals/visibility — 全部已开终端窗的实况可见性计数（桌宠菜单胶囊）：
  // 合并面枚举目标后逐个查实况；探不到的目标不进计数。每目标一枪 powershell
  //（实测整档 ~14s），15s TTL 缓存——菜单频繁开关不打爆探测，陈旧半分钟无感。
  if (pathname === '/terminals/visibility' && req.method === 'GET') {
    if (visCountCache && Date.now() - visCountCache.at < VIS_COUNT_TTL_MS) {
      sendJson(res, 200, visCountCache.value);
      return true;
    }
    const opener = deps.opener ?? defaultProjectOpener;
    const settings = await readDaemonSettings();
    const list = opener.listTerminals ?? defaultProjectOpener.listTerminals!;
    const getVis = opener.terminalVisibility ?? defaultProjectOpener.terminalVisibility!;
    const seen = new Set<string>();
    const targets: { dir: string; id: string }[] = [];
    await Promise.all(
      deps.projects.list().map(async (project) => {
        try {
          for (const t of await list(project.path, settings.terminal)) {
            if (seen.has(t.id)) continue;
            seen.add(t.id);
            targets.push({ dir: project.path, id: t.id });
          }
        } catch {
          // 单项目枚举失败隔离：计数照常回
        }
      }),
    );
    const vis = await Promise.all(
      targets.map((t) => getVis(t.dir, t.id, settings.terminal).catch(() => null)),
    );
    visCountCache = {
      at: Date.now(),
      value: {
        visible: vis.filter((v) => v === 'visible').length,
        hidden: vis.filter((v) => v === 'hidden').length,
      },
    };
    sendJson(res, 200, visCountCache.value);
    return true;
  }

  // POST /terminals/visibility — 批量显隐全部已开终端窗（桌宠右键菜单）：逐项目
  // 枚举可附加目标（合并面 = 全部有显隐通道的后端各列各的）后逐个 setVis；单项目
  // 枚举/切换失败隔离计入 failed，不拖垮其余。无显隐通道的后端逐项目静默跳过。
  if (pathname === '/terminals/visibility' && req.method === 'POST') {
    let body: { visibility?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || '{}') as typeof body;
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    if (body.visibility !== 'hide' && body.visibility !== 'show') {
      sendJson(res, 400, { error: "visibility must be 'hide' or 'show'" });
      return true;
    }
    const opener = deps.opener ?? defaultProjectOpener;
    const settings = await readDaemonSettings();
    const list = opener.listTerminals ?? defaultProjectOpener.listTerminals!;
    const setVis = opener.setTerminalVisibility ?? defaultProjectOpener.setTerminalVisibility;
    if (!setVis) {
      sendJson(res, 409, { error: 'Terminal preset has no window visibility channel' });
      return true;
    }
    let changed = 0;
    const failed: string[] = [];
    const seen = new Set<string>();
    for (const project of deps.projects.list()) {
      try {
        const targets = await list(project.path, settings.terminal);
        for (const t of targets) {
          if (seen.has(t.id)) continue;
          seen.add(t.id);
          await setVis(project.path, t.id, body.visibility as 'hide' | 'show', settings.terminal);
          changed += 1;
        }
      } catch {
        failed.push(project.path);
      }
    }
    setTimeout(() => void deps.terminalRefresher?.refreshNow(), 600);
    visCountCache = null; // 切换后计数即失真，下一拍重探
    sendJson(res, 200, { ok: true, changed, failed });
    return true;
  }

  // --- 项目配置（存储路径 + 终端窗口行为）---
  // GET：回配置 + 生效目录（自定义 ?? 全局默认）。PUT：校验绝对路径 + mkdirSync
  // 试写（写不进的目录当场拒，不留一个存了也落不了盘的配置）；空串 = 清回全局默认。
  // 存量文件留原处（uploads 行记 dir），新上传走新路径，零迁移。hideWindow =
  // 打开/唤出终端窗口后顺手系统级隐藏（缺省 false）。
  const storageMatch = pathname.match(/^\/projects\/(\d+)\/storage$/);
  if (storageMatch) {
    const project = deps.projects.getById(Number(storageMatch[1]));
    if (!project) {
      sendJson(res, 404, { error: 'Project not found' });
      return true;
    }
    const meta = deps.projects.getMeta(project.id) as { storage?: ProjectStorage } | null;
    const storage: ProjectStorage = meta?.storage ?? {};
    const fallback = deps.uploads?.defaultDir ?? getUploadsDir();
    if (req.method === 'GET') {
      sendJson(res, 200, {
        storage,
        effective: {
          images: storage.images || fallback,
          files: storage.files || fallback,
        },
      });
      return true;
    }
    if (req.method === 'PUT') {
      let body: { images?: unknown; files?: unknown; hideWindow?: unknown };
      try {
        body = JSON.parse(await readBody(req)) as { images?: unknown; files?: unknown; hideWindow?: unknown };
      } catch {
        sendJson(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (body.hideWindow !== undefined && typeof body.hideWindow !== 'boolean') {
        sendJson(res, 400, { error: '"hideWindow" must be a boolean' });
        return true;
      }
      const next: ProjectStorage = {
        ...(body.hideWindow !== undefined ? { hideWindow: body.hideWindow } : {}),
      };
      for (const key of ['images', 'files'] as const) {
        const raw = body[key];
        if (raw === undefined || raw === null || raw === '') {
          next[key] = null;
          continue;
        }
        if (typeof raw !== 'string') {
          sendJson(res, 400, { error: `"${key}" must be a string or null` });
          return true;
        }
        const dir = raw.trim();
        if (!path.isAbsolute(dir)) {
          sendJson(res, 400, { error: `"${key}" must be an absolute path` });
          return true;
        }
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
        } catch (e) {
          sendJson(res, 400, {
            error: `"${key}" is not writable: ${e instanceof Error ? e.message : String(e)}`,
          });
          return true;
        }
        next[key] = dir;
      }
      deps.projects.setMeta(project.id, { storage: next });
      deps.dataBus?.emit({ key: 'projects' });
      sendJson(res, 200, {
        storage: next,
        effective: {
          images: next.images || fallback,
          files: next.files || fallback,
        },
      });
      return true;
    }
    return false;
  }

  return false;
}
