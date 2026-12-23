import path from 'node:path';
import type { ProjectEntry } from './service.js';
import type { ProjectRow } from '../../repositories/projects.js';
import type { DataFrame } from '../data-bus.js';
import { groupOfDependencyFile } from './graph-grouping.js';

export function relativeProjectFile(projectRoot: string, filePath: string): string | null {
  const abs = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(projectRoot, filePath);
  const rel = path.relative(path.resolve(projectRoot), abs).split(path.sep).join('/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  return rel;
}

export class ArchitectureActivityPublisher {
  private readonly activityAt = new Map<string, number>();

  constructor(
    private readonly opts: {
      isEnabled: () => boolean;
      hasSubscribers: () => boolean;
      getEntry: (projectId: number) => ProjectEntry | undefined;
      getProject: (projectId: number) => ProjectRow | undefined;
      emit: (frame: DataFrame) => void;
    },
  ) {}

  async publish(projectId: number, filePath: string): Promise<void> {
    try {
      if (!this.opts.isEnabled() || !this.opts.hasSubscribers()) return;
      const entry = this.opts.getEntry(projectId);
      const project = this.opts.getProject(projectId);
      if (!entry || !project) return;
      const rel = relativeProjectFile(project.path, filePath);
      if (!rel) return;
      const active = entry.store.activeSnapshot('baseline');
      if (!active) return;
      const present = entry.db
        .prepare("SELECT 1 AS ok FROM snapshot_files WHERE snapshot_id = ? AND file_path = ? AND file_status = 'present' LIMIT 1")
        .get(active.snapshot_id, rel);
      if (!present) return;
      const now = Date.now();
      const throttleKey = `${projectId}:${rel}`;
      if (now - (this.activityAt.get(throttleKey) ?? 0) < 250) return;
      if (this.activityAt.size > 1000) this.activityAt.clear();
      this.activityAt.set(throttleKey, now);
      const modules = (await entry.knowledge.listModules('approved')).items;
      const group = groupOfDependencyFile(rel, modules, 'module');
      this.opts.emit({
        key: 'architectureActivity',
        projectPath: project.path,
        payload: {
          projectId,
          filePath: rel,
          nodeId: group.id,
          nodeName: group.name,
          nodeKind: group.kind,
          at: new Date(now).toISOString(),
        },
      });
    } catch {
      /* best-effort activity highlight */
    }
  }
}
