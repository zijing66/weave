import { join } from 'node:path';
import type { EventSource, LogRecord, LogSource } from '@weavecode/harness';
import { projectHarnessIds } from '../daemon/project-harnesses.js';
import type { HookEventInput } from '../repositories/hook-events.js';
import type { ProjectRepository, ProjectRow } from '../repositories/projects.js';
import { insertBatch, type InboxRecord, type IngestSink } from './inbox-files.js';

// ---- 拉取式采集（`logs` 槽）：codex rollout 这类没有 push 面的 harness ----

/** 日志源扫描间隔：durable 文件尾读，秒级够用，不与 200ms 的 inbox 热循环同频。 */
export const LOGS_TICK_MS = 1000;

export interface LogPollDeps extends IngestSink {
  /** 活跃项目（归档不采：归档即焚，与 inbox 同口径）。 */
  projects: Pick<ProjectRepository, 'list'>;
  /** 归一化面（规范事件名）——与 hook 侧同一份 adapter，不另造一条链。 */
  adapters: readonly EventSource[];
  /** 游标根：`<dataDir>/logs`（每个 harness 一个子目录，路径归 harness 自己）。 */
  logsDir: string;
  sources: readonly LogSource[];
}

/**
 * 一轮日志轮询 → 与 inbox **同形**的入库记录（主线程照旧补 SSE / 规则分发）。
 *
 * 白名单 = 「项目路径 × 该项目 init 时选的 harness」：只有真接入了这个 harness 的
 * 项目才采（未 weave 化的项目回落默认 harness，不算），否则本机别的项目里跑的
 * 会话会串进 dashboard。cwd 的路径归一归日志源，这里按原文等值匹配。
 */
export async function pollLogsOnce(deps: LogPollDeps): Promise<InboxRecord[]> {
  if (deps.sources.length === 0) return [];
  const byCwd = new Map<string, ProjectRow>();
  for (const project of deps.projects.list()) {
    const ids = await projectHarnessIds(project.path);
    if (deps.sources.some((s) => ids.includes(s.harness))) byCwd.set(project.path, project);
  }
  if (byCwd.size === 0) return [];

  const records: InboxRecord[] = [];
  for (const source of deps.sources) {
    const adapter = deps.adapters.find((a) => a.source === source.harness);
    if (!adapter) continue;
    let polled: LogRecord[];
    try {
      polled = await source.poll({
        stateDir: join(deps.logsDir, source.harness),
        cwdWhitelist: [...byCwd.keys()],
      });
    } catch {
      continue; // 日志源读不动不该拖垮 inbox（下一拍再试）
    }
    const groups = new Map<ProjectRow, HookEventInput[]>();
    for (const record of polled) {
      const project = record.report.cwd ? byCwd.get(record.report.cwd) : undefined;
      if (!project) continue;
      try {
        const input = adapter.normalize(record.report, project.id) as HookEventInput;
        input.createdAt = record.at; // 历史回填不印成插入时刻
        const group = groups.get(project);
        if (group) group.push(input);
        else groups.set(project, [input]);
      } catch {
        // 单条坏报告不拖垮整批
      }
    }
    for (const [project, inputs] of groups) {
      try {
        const ids = insertBatch(deps, project, inputs);
        for (let i = 0; i < inputs.length; i++) {
          records.push({ eventId: ids[i]!, projectId: project.id, input: inputs[i]! });
        }
      } catch (e) {
        // 游标已推进：这批读过就不重读（宁可漏这几条，也不热循环刷同一段日志）
        console.error('[weave] log ingest failed:', e);
      }
    }
  }
  return records;
}
