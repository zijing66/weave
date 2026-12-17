import type { BackgroundTaskFact } from '@weavecode/harness';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { NormalizedHookPayload } from './types.js';
import type { TrackedWorkflow } from './activity-types.js';

/** 宿主 background task id ↔ workflow runId 两套 id 命名空间的别名交汇点。 */
interface WorkflowReceipt {
  taskId?: unknown;
  runId?: unknown;
  workflowName?: unknown;
}

/** workflow 账：runId 真账 + taskId 别名（快照按 taskId 找账时落到 runId 真账）。 */
export class WorkflowLedger {
  private readonly workflows = new Map<string, Map<string, TrackedWorkflow>>();
  /** sessionId →（宿主 background task id → workflow runId）别名：同一 workflow
   *  两套 id 命名空间（快照面 = taskId 如 wxhelbqtd；磁盘 journal 面 = runId 如
   *  wf_xxx），唯一交汇点 = PostToolUse(Workflow) 回执同时带的两个 id。 */
  private readonly aliasByTaskId = new Map<string, Map<string, string>>();
  /** 已补采过别名的会话（进程内一次）。 */
  private readonly aliasSeeded = new Set<string>();

  constructor(private readonly deps: { hookEvents: Pick<HookEventRepository, 'listBySession'> }) {}

  /** 启动回执：taskId ↔ runId 建别名（已在账上且缺名则补名）。 */
  recordReceipt(sessionId: string, resp: WorkflowReceipt): void {
    if (typeof resp.taskId !== 'string' || typeof resp.runId !== 'string') return;
    this.aliasMap(sessionId).set(resp.taskId, resp.runId);
    const name = typeof resp.workflowName === 'string' ? resp.workflowName : undefined;
    if (name) {
      const hit = this.workflowMap(sessionId).get(resp.runId);
      if (hit && !hit.name) hit.name = name;
    }
  }

  /** background_tasks 快照里的 workflow 部分：按别名落 runId 真账，不在快照的翻 completed。 */
  reconcile(sessionId: string, tasks: BackgroundTaskFact[], now: string): void {
    for (const task of tasks) {
      if (task.type !== 'workflow') continue;
      // 与 shell 同属运行态：upsert + 不在快照翻 completed（照 shell 模式）。
      // 快照 id 可能是宿主 taskId——先解别名落到 runId 真账，避免同一 workflow
      // 在账上双行（taskId 行 + runId 行）。别名补采挪到首见 workflow 才做
      // （曾放 seedFromDb 逐会话 eager：2000 行/会话 × 全部会话 = 36 万行 360MB
      // payload parse，冷启动独占 6s——而全库 Workflow 回执只有 1 条）。
      this.ensureAliases(sessionId);
      const map = this.workflowMap(sessionId);
      const id = this.aliasMap(sessionId).get(task.id) ?? task.id;
      const hit = map.get(id);
      if (hit) {
        hit.status = task.status;
        hit.lastSeenAt = now;
        if (task.description && !hit.description) hit.description = task.description;
        if (task.name && !hit.name) hit.name = task.name;
      } else {
        map.set(id, {
          runId: id,
          status: task.status,
          ...(task.name ? { name: task.name } : {}),
          ...(task.description ? { description: task.description } : {}),
          lastSeenAt: now,
        });
      }
    }
    const workflowMap = this.workflows.get(sessionId);
    if (workflowMap) {
      // 快照 id 过别名再比对（快照恒发 taskId，账键恒 runId）。
      const alias = this.aliasMap(sessionId);
      const alive = new Set(
        tasks.filter((t) => t.type === 'workflow').map((t) => alias.get(t.id) ?? t.id),
      );
      for (const [, hit] of workflowMap) if (!alive.has(hit.runId)) hit.status = 'completed';
    }
  }

  /** 某会话的 workflow 账。 */
  workflowsOf(sessionId: string): Map<string, TrackedWorkflow> {
    return this.workflows.get(sessionId) ?? new Map();
  }

  /** 别名补采：PostToolUse(Workflow) 回执滑出 seed 窗口（长会话几百条工具事件很
   *  常见）时，重启重建的别名映射会缺——定向查库补一遍（走 session+type 索引，
   *  每会话进程内一次；回执占比极小，扫不动账）。 */
  ensureAliases(sessionId: string): void {
    if (this.aliasSeeded.has(sessionId)) return;
    this.aliasSeeded.add(sessionId);
    try {
      for (const row of this.deps.hookEvents.listBySession(sessionId, 2000, undefined, ['PostToolUse'])) {
        let payload: NormalizedHookPayload | null = null;
        try {
          payload = JSON.parse(row.payload) as NormalizedHookPayload;
        } catch {
          continue;
        }
        if (payload?.toolName !== 'Workflow') continue;
        this.recordReceipt(sessionId, (payload.toolResponse ?? {}) as WorkflowReceipt);
      }
    } catch {
      // 查库失败不拦合账：别名缺 = 可能双行，下次进程重启再补
    }
  }

  forget(sessionId: string): void {
    this.workflows.delete(sessionId);
    this.aliasByTaskId.delete(sessionId);
    this.aliasSeeded.delete(sessionId);
  }

  private workflowMap(sessionId: string): Map<string, TrackedWorkflow> {
    const map = this.workflows.get(sessionId) ?? new Map<string, TrackedWorkflow>();
    this.workflows.set(sessionId, map);
    return map;
  }

  private aliasMap(sessionId: string): Map<string, string> {
    const map = this.aliasByTaskId.get(sessionId) ?? new Map<string, string>();
    this.aliasByTaskId.set(sessionId, map);
    return map;
  }
}
