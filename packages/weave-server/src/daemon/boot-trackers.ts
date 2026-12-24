import path from 'node:path';
import { hooksRoot } from '../hooks/mirror.js';
import { QuestionTracker } from '../hooks/question-tracker.js';
import { ActivityTracker } from '../hooks/activity-tracker.js';
import { SideQuestionRepository } from '../repositories/side-questions.js';
import { rearmSideSettles, type SideQuestionDeps } from '../hooks/side-questions.js';
import { DashboardRateCache } from '../hooks/dashboard-rate.js';
import { startDashboardPusher } from './dashboard-pusher.js';
import type { DataBus } from './data-bus.js';
import type { HookEventBus } from '../hooks/bus.js';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { SessionProbe } from './session-probe.js';
import type { MessageDeliverer } from '../hooks/message-deliverer.js';
import type { DatabaseSync } from 'node:sqlite';

export interface QuestionBlockedRef {
  notify:
    | ((input: { sessionId: string; kind: 'question' | 'permission' | 'switch'; text: string }) => void)
    | null;
}

export interface DaemonTrackerDeps {
  db: DatabaseSync;
  hookSessions: SessionRepository;
  hookEvents: HookEventRepository;
  hookBus: HookEventBus;
  dataBus: DataBus;
  projects: ProjectRepository;
  sessionProbe: SessionProbe;
  messageDeliverer: MessageDeliverer;
  questionBlockedRef: QuestionBlockedRef;
  /** 重查询走读 worker（缺省回落主线程分片查询，测试/无 worker 场景）。 */
  recentBySessions?: HookEventRepository['recentBySessions'];
}

export function createDaemonTrackers(deps: DaemonTrackerDeps) {
  const { db, hookSessions, hookEvents, hookBus, dataBus, projects, sessionProbe, messageDeliverer, questionBlockedRef } = deps;
  // 阻塞问答跟踪（AskUserQuestion / 计划与权限确认）：内存状态机挂 ingest
  // 事件流（inbox-worker 消费线程驱动），重启恢复走落盘账 + seedFromDb 重放。
  const questionTracker = new QuestionTracker(
    {
      sessions: hookSessions,
      hookEvents,
      // 新挂起待答 → 广播提醒帧（web 弹 toast/系统通知；作答入口仍是手动点图标）。
      onPending: (entry) => {
        hookBus.emit({
          kind: 'question.pending',
          sessionId: entry.sessionId,
          harness: entry.harness,
          count: entry.questions.length,
          at: entry.at,
        });
        questionBlockedRef.notify?.({
          sessionId: entry.sessionId,
          kind: entry.kind,
          text: entry.questions.map((q) => q.question).join('\n\n').trim(),
        });
      },
      // 待答面变化 → 绝对值快照直推 SSE（web 不再帧到后重拉 GET /messaging/questions）。
      onChange: () => {
        dataBus.emit({ key: 'sessionQuestions', payload: questionTracker.snapshot() });
      },
      // 手动了结掉那个对话框（ESC / 选掉）⇒ 问题面失据，读时顺手摘掉。
      interruptedAt: (sessionId) => {
        const session = hookSessions.getBySessionId(sessionId);
        if (!session) return null;
        return sessionProbe.interruptedAt(
          sessionId,
          hookSessions.lastMainEventAtOf(sessionId) ?? session.lastSeenAt,
        );
      },
    },
    path.join(hooksRoot(), 'question-pending.json'),
  );
  // 会话活动跟踪（子 agent/后台 shell/任务清单的事件账；文件面在 activity 槽）。
  const activityTracker = new ActivityTracker({ sessions: hookSessions, hookEvents });
  // 两个 tracker 共用一份每会话 50 条扫描与解析（question 取尾部 12 条）；重查询
  // 走独立读线程，ingest 经 seedGate 等它跑完再处理（不重放/新事件交错）。
  const recentBySessions = deps.recentBySessions ?? ((ids, limit) => hookEvents.recentBySessions(ids, limit));
  const seedGate = new Promise<void>((resolve) => setImmediate(resolve))
    .then(async () => {
      const seedRows = await recentBySessions(
        hookSessions.list().map((s) => s.sessionId),
        50,
      );
      await Promise.all([
        questionTracker.seedFromDb(seedRows),
        activityTracker.seedFromDb(seedRows),
      ]);
    })
    .then(
      () => undefined,
      () => undefined,
    );
  // 旁路会话历史（claude = /btw）：宿主两侧都不落盘，只有 weave 自己发过的问句
  // 才知道——回答由采集事件认领回来（判据归 harness 能力面）。
  const sideQuestions = new SideQuestionRepository(db);
  // 仪表盘速率快照：ingest 时累加、读侧 O(点数)；daemon 重启后首次读回填一次库。
  const dashboardRate = new DashboardRateCache();
  // 首页仪表盘：每 10s 推一帧 dashboard.rate（快照读内存桶，总量走索引轻查询）
  const dashboardPusher = startDashboardPusher({
    rate: dashboardRate,
    events: hookEvents,
    sessions: hookSessions,
    projects,
    bus: hookBus,
  });
  const sideQuestionDeps: SideQuestionDeps = {
    repo: sideQuestions,
    bus: hookBus,
    // 稳定窗落定才收起宿主的 btw 面板（一记 ESC）：面板是 local JSX UI，开着会
    // 一直吃键盘——后续投递会落进面板里白丢。ESC 正是它的关闭键。挪到落定点，
    // 稳定窗内的误认领被替换时就不再多打这一记。**只发这一记**：走 interrupt 的
    // 梯子会把后面的裸 ESC / Ctrl+B 打进主线程（Ctrl+B 转后台 = 收尾杀掉当前回合）。
    settle: (row) => void messageDeliverer.closeSidePanel(row.sessionId),
  };
  // 重启恢复稳定窗：内存计时器随进程走了，answered 未落定的行重挂收尾（btw 面板滞留的
  // 缺口之一；窗已闭的不补发——补一记 ESC 可能打断主回合）。
  rearmSideSettles(sideQuestionDeps);
  return {
    questionTracker,
    activityTracker,
    seedGate,
    sideQuestions,
    dashboardRate,
    dashboardPusher,
    sideQuestionDeps,
  };
}
