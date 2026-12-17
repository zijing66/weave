import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OrchestrationRunStatus } from '../../../repositories/orchestrations.js';
import { toRunSummary } from '../../../repositories/orchestrations.js';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import { intParam } from './shared.js';

const RUN_STATUSES = new Set<OrchestrationRunStatus>([
  'running',
  'done',
  'failed',
  'cancelled',
  'interrupted',
]);

/**
 * 编排运行日志路由：列表/全清/详情/取消。返回 true = 本路由认领。
 */
export async function handleOrchestrationRunRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  if (pathname === '/messaging/orchestration-runs') {
    if (!deps.orchestrationRuns) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    if (req.method === 'GET') {
      const status = url.searchParams.get('status') || undefined;
      if (status && !RUN_STATUSES.has(status as OrchestrationRunStatus)) {
        sendJson(res, 400, { error: `Unknown run status: ${status}` });
        return true;
      }
      const page = deps.orchestrationRuns.query({
        orchestrationId: intParam(url, 'orchestrationId'),
        projectId: intParam(url, 'projectId'),
        status,
        text: url.searchParams.get('text') || undefined,
        before: intParam(url, 'before'),
        limit: intParam(url, 'limit'),
      });
      sendJson(res, 200, { runs: page.runs.map(toRunSummary), nextBefore: page.nextBefore });
      return true;
    }
    if (req.method === 'DELETE') {
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'finished';
      const projectId = intParam(url, 'projectId');
      if (scope === 'all') {
        // 全清 = 先停手再删：运行态活着却没有行可写，只会静默失败。
        for (const run of deps.orchestrationRuns.listRunning()) {
          if (projectId != null && run.projectId !== projectId) continue;
          deps.orchestrationEngine?.cancel(run.id);
        }
      }
      sendJson(res, 200, {
        ok: true,
        deleted: deps.orchestrationRuns.clear(scope, projectId),
      });
      return true;
    }
  }

  const runDetailMatch = pathname.match(/^\/messaging\/orchestration-runs\/(\d+)$/);
  if (runDetailMatch && req.method === 'GET') {
    if (!deps.orchestrationRuns) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const run = deps.orchestrationRuns.getById(Number(runDetailMatch[1]));
    if (!run) {
      sendJson(res, 404, { error: 'Run not found' });
      return true;
    }
    // 详情 = summary + state：列表行带 pendingCounts 无 state，原始行反之——
    // web 的 OrchestrationRunRow 两者都要（展开行直接顶替列表行渲染）。
    sendJson(res, 200, { run: { ...toRunSummary(run), state: run.state } });
    return true;
  }

  const cancelRunMatch = pathname.match(/^\/messaging\/orchestration-runs\/(\d+)\/cancel$/);
  if (cancelRunMatch && req.method === 'POST') {
    if (!deps.orchestrationRuns) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const run = deps.orchestrationRuns.getById(Number(cancelRunMatch[1]));
    if (!run) {
      sendJson(res, 404, { error: 'Run not found' });
      return true;
    }
    if (run.status !== 'running') {
      sendJson(res, 409, { error: `Run already ${run.status}` });
      return true;
    }
    if (!deps.orchestrationEngine?.cancel(run.id)) {
      deps.orchestrationRuns.finish(run.id, 'cancelled');
    }
    sendJson(res, 200, { ok: true, runId: run.id });
    return true;
  }

  return false;
}
