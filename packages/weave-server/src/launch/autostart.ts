import type { WeaveServerDeps } from '../daemon/server.js';
import { readLaunchFile } from './store.js';
import { runEntry } from './core.js';

/**
 * launch 条目的 Host 自启（2026-12-10 计划 §7）：supervisor「Host 连上」即扫各
 * 项目 launch.json 的 autostart 条目，按条目查无活实例才 spawn。Host 每次重连
 * 都会再触发（幂等闸 = 活实例查询）；Host 手停期间不重连、不 sweep。
 *
 * 这层封装的存在理由是入口漂移（SessionSweeper 同款）：dev-entry.ts 与 start.ts
 * 两处装配 supervisor，「启动挂钩两处同装」曾实测漏挂——挂 autostart 只许经它。
 */
export function startLaunchAutostart(deps: WeaveServerDeps): void {
  const supervisor = deps.runtimeSupervisor;
  if (!supervisor) return;
  supervisor.onHostReady(() => {
    void sweepAutostart(deps);
  });
}

async function sweepAutostart(deps: WeaveServerDeps): Promise<void> {
  // single-flight：Host 重连风暴与用户手点 run 并发时，per-entry 查活闸虽在
  // runEntry 侧（spawn 前重读档），sweep 自身重入也只放一拍。
  if (sweeping) return;
  sweeping = true;
  try {
    for (const project of deps.projects.list()) {
      let file;
      try {
        file = await readLaunchFile(project.path);
      } catch {
        continue;
      }
      for (const entry of file.entries) {
        if (!entry.autostart || entry.target !== 'web') continue;
        const live = (deps.agentInstances?.listByProject(project.id) ?? []).some(
          (r) =>
            r.launchEntryId === entry.id &&
            (r.status === 'created' || r.status === 'running' || r.status === 'starting'),
        );
        if (live) continue;
        try {
          await runEntry(deps, project.id, entry.id);
        } catch {
          // 自启失败只跳过（实例行由 runEntry 内部落库链路负责），不重试不轰炸。
        }
      }
    }
  } finally {
    sweeping = false;
  }
}

let sweeping = false;
