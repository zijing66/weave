import type { WeaveServerDeps } from '../daemon/server.js';
import { readLaunchFile } from './store.js';
import { runEntry } from './core.js';

/**
 * launch 条目的 Host 自启（2026-12-10 计划 §7）：supervisor「Host 连上」即扫各
 * 项目 launch.json 的 autostart 条目，交给 runEntry 的 onlyIfNotLive 闸（per-entry
 * 串行段内查活）——Host 每次重连都会再触发；Host 手停期间不重连、不 sweep。
 *
 * 这层封装的存在理由是入口漂移（SessionSweeper 同款）：dev-entry.ts 与 start.ts
 * 两处装配 supervisor，「启动挂钩两处同装」曾实测漏挂——挂 autostart 只许经它。
 */
export function startLaunchAutostart(deps: WeaveServerDeps): void {
  const supervisor = deps.runtimeSupervisor;
  if (!supervisor) return;
  // single-flight 收口在本次装配的闭包里（不落 module 全局——多次装配互不挤占）。
  let sweeping = false;
  supervisor.onHostReady(() => {
    if (sweeping) return;
    sweeping = true;
    void sweepAutostart(deps).finally(() => {
      sweeping = false;
    });
  });
}

async function sweepAutostart(deps: WeaveServerDeps): Promise<void> {
  for (const project of deps.projects.list()) {
    let file;
    try {
      file = await readLaunchFile(project.path);
    } catch {
      continue;
    }
    for (const entry of file.entries) {
      if (!entry.autostart || entry.target !== 'web') continue;
      try {
        // onlyIfNotLive：查活在 runEntry 的 per-entry 串行段内重验——手动 run
        // 抢先 spawn 则跳过（返回 instanceId null），等待期间条目被改/删也按
        // 档案现值裁决，不启动旧快照。
        await runEntry(deps, project.id, entry.id, {}, { onlyIfNotLive: true });
      } catch {
        // 自启失败/条目已删只跳过，不重试不轰炸。
      }
    }
  }
}
