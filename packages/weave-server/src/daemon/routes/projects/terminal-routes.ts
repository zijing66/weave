import fs from 'node:fs';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { readBody, sendJson } from '../../http.js';
import { readDaemonSettings, resolveWebShell } from '../../settings.js';
import {
  closeTerminalsIn,
  defaultProjectOpener,
  readTerminalWorld,
  terminalBackendFor,
} from '../../opener.js';
import { spawnHeadlessInstance } from '../../session-open.js';
import { scheduleHideWindow } from './storage.js';

/** GET /terminals/visibility 的短 TTL 缓存（桌宠菜单频繁开关不打爆逐窗探测）。 */
let visCountCache: { at: number; value: { visible: number; hidden: number } } | null = null;
const VIS_COUNT_TTL_MS = 15_000;

/**
 * 项目终端域路由：目录/终端打开、关终端、唤出终端、显隐、pane/终端枚举、
 * 终端角标。返回 true = 本路由认领；false = 未命中，主链继续。
 */
export async function handleProjectTerminalRoutes(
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
      const liveCounts =
        deps.agentInstances?.liveHeadlessCounts(await deps.runtimeSupervisor?.liveInstanceIds()) ?? {};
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

  return false;
}
