import { readdir } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { WeaveServerDeps } from './server.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { DataBus } from './data-bus.js';
import type { WatchService } from '../watch/watch-service.js';
import { BackupEngine } from './backup.js';
import { startBackupScheduler } from './backup-scheduler.js';
import { MoveEngine } from './move.js';
import { readInitRuntime } from '../install/init-files.js';
import { spawnInit } from './routes/project-init.js';
import { readDaemonSettingsSync } from './settings.js';
import { getBackupsDir } from '../db/paths.js';

/** 每日自动备份与项目迁移引擎的启动装配（boot.ts 拆出）。 */
export interface DaemonBackupDeps {
  db: DatabaseSync;
  projects: ProjectRepository;
  dataBus: DataBus;
  watch: WatchService;
}

export function createDaemonBackupEngines(deps: DaemonBackupDeps): {
  backupEngine: WeaveServerDeps['backupEngine'];
  moveEngine: WeaveServerDeps['moveEngine'];
} {
  const { db, projects, dataBus, watch } = deps;
    // 每日自动备份（配置面）：引擎 + 每分钟一看的调度（settings backup 段）。
    const backupEngine = new BackupEngine({
      db,
      onChange: () => dataBus.emit({ key: 'backupStatus', payload: { status: backupEngine.status } }),
    });
    // 项目迁移引擎（复制语义）：validate 同步段失败路由 400；复制后 DB 切 path
    // + 自动 `weave init`（codex trust 按新路径重建）。
    const moveEngine = new MoveEngine({
      projects,
      setPath: (id, newPath) => projects.setPath(id, newPath),
      reconcile: () => watch.reconcile(),
      emitProjects: () => dataBus.emit({ key: 'projects' }),
      onChange: () => dataBus.emit({ key: 'moveStatus', payload: { status: moveEngine.status } }),
      runInit: async (projectPath) => {
        const runtime = await readInitRuntime(projectPath);
        if (runtime.harnesses.length === 0) return; // 没 init 过的项目无从跑
        const flag =
          runtime.preset === 'minimal'
            ? '--preset=minimal'
            : runtime.preset === 'full'
              ? '--preset=full'
              : null;
        await spawnInit(projectPath, runtime.harnesses, flag);
      },
    });
    startBackupScheduler({
      engine: backupEngine,
      config: () => readDaemonSettingsSync().backup ?? { enabled: true, hour: 1, includeHistory: false },
      hasBackupToday: async () => {
        // 与引擎写盘同目录（getBackupsDir() 无参 = <cache>/backups）：带 dataRoot
        // 会再拼一层成 <data>/cache/backups——查的是个空目录，闸永假，热更新重启
        // 每轮都补跑一次备份（2026-11-19 实测）。
        const names = await readdir(getBackupsDir()).catch(() => [] as string[]);
        const today = new Date();
        const p = (n: number) => String(n).padStart(2, '0');
        const prefix = `weave-backup-${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}-`;
        return names.some((n) => n.startsWith(prefix));
      },
    });

  return { backupEngine, moveEngine };
}
