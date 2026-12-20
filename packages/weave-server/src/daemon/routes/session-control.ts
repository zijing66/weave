import { z } from 'zod';
import { isHarness } from '@weavecode/core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import { composeAnswerAtoms } from '../../hooks/answer-keys.js';
import { readSideQuestions } from '../../hooks/side-questions.js';
import { projectInScope } from '../caller-scope.js';

const SideQuestionBody = z.object({ question: z.string().min(1).max(4_000) });

/** 模型切换：名字用户自填（网关模型 ID 会增删，不做静态映射表），形态由 deliverer 验。 */
const SetModelBody = z.object({ model: z.string().min(1).max(128) });
const SetEffortBody = z.object({ level: z.string().min(1).max(32) });
/** 回退选条目：面板里的列表绝对索引（进确认屏后会读回宿主给的选项）。 */
const RewindPrepareBody = z.object({ index: z.number().int().min(0).max(10_000) });

/** 回退提交：确认屏上原样的选项文案（档位由宿主决定，weave 不自己编）。 */
const RewindCommitBody = z.object({ option: z.string().min(1).max(120) });

/** 直接回退（无面板通道）：回退点执行键（harness 的不透明字符串，原文送回）。 */
const RewindRevertBody = z.object({ turnId: z.string().min(1).max(128) });

/** 阻塞问答作答：整 call 一次提交（含收尾屏的 Submit/Cancel 选项）——每问送选项
 *  下标（多选 = 勾选集，空 = 未作答）、输入行另带文本；键序由 harness 规格拼装，
 *  服务端白名单逐个原子校验后经终端通道打进 pane。 */
const AnswerBody = z.object({
  answers: z
    .array(
      z.object({
        questionKey: z.string().min(1),
        options: z.array(z.number().int().min(0)).max(32),
        /** 宿主自有「自定义输入」行的文本（该行会在终端进文本框）。 */
        text: z.string().max(2000).optional(),
      }),
    )
    .min(1),
});

/**
 * 会话控制域路由：中断、关 pane、执行模式/模型/思考强度切换、阻塞问答作答、
 * 旁路会话（/btw）。全部经 MessageDeliverer 的层② 终端通道打键。返回 true = 本路由
 * 认领；false = 未命中，主链继续。
 */
export async function handleSessionControlRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 中断：向会话 pane 打一记 ESC（停止正在跑的回合；键序固定死在服务端）----
  // 语义（2026-10-28 裁决）：ESC 送进运行中的会话 = **必然中断**——宿主收到 ESC
  // 就停，只是中断标记要等工具收尾才写进转录（实测 10–29s）。故键送出即答成功，
  // 不做「等标记确认」的阻塞轮询（那只会把「正在停」误报成失败）；「已中断」的
  // 呈现交给 interruptRefresher 在标记落地后推 sessionInterrupt 帧。
  const interruptMatch = pathname.match(/^\/sessions\/([^/]+)\/interrupt$/);
  if (interruptMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(interruptMatch[1]!);
    const result = await deps.messageDeliverer.interrupt(sessionId);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    // 标记落地要等工具收尾（10–29s）：补两拍探针，让「生成中」尽快变「已中断」
    // （不补则要等下一个 5s 周期拍；12s 那拍兜工具收尾慢的）。
    setTimeout(() => deps.interruptRefresher?.tick(), 1_500);
    setTimeout(() => deps.interruptRefresher?.tick(), 12_000);
    // confirmed=false = 补完键屏上还挂着 `esc to interrupt`（工具执行窗口吞键）：
    // 键已送出、但宿主没停，UI 据此说真话而不是摆成功态。
    sendJson(res, 200, { ok: true, sessionId, confirmed: result.confirmed });
    return true;
  }

  // ---- 关 pane：会话生命周期收尾（宿主随 pane 一起退出；会话行与它的对话照常保留）----
  const closePaneMatch = pathname.match(/^\/sessions\/([^/]+)\/close-pane$/);
  if (closePaneMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(closePaneMatch[1]!);
    const result = await deps.messageDeliverer.closePane(sessionId);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    // pane 没了 = 会话进程也没了，而这两件事都不发 hook 事件：补一拍判活与终端
    // 分块，让「活着」的图标与分组尽快摘掉（不补则要等 15s/30s 的周期拍）。
    setTimeout(() => {
      deps.livenessRefresher?.tick();
      void deps.terminalRefresher?.refreshNow();
    }, 600);
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 执行模式切换：一记 Shift+Tab（宿主自己算下一个模式；键序固定死在服务端）----
  const modeMatch = pathname.match(/^\/sessions\/([^/]+)\/mode$/);
  if (modeMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(modeMatch[1]!);
    const result = await deps.messageDeliverer.cycleMode(sessionId);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 手动提交：一记回车（提交宿主输入框里现成的内容；键序固定死在服务端）----
  const enterMatch = pathname.match(/^\/sessions\/([^/]+)\/enter$/);
  if (enterMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(enterMatch[1]!);
    const result = await deps.messageDeliverer.pressEnter(sessionId);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 手动硬中断：一记 Ctrl+C（不落转录标记，只报送出；键序固定死在服务端）----
  const ctrlCMatch = pathname.match(/^\/sessions\/([^/]+)\/ctrl-c$/);
  if (ctrlCMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(ctrlCMatch[1]!);
    const result = await deps.messageDeliverer.pressCtrlC(sessionId);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 模型切换：宿主自己的 `/model <名>`（会话级、不落盘）----
  const modelMatch = pathname.match(/^\/sessions\/([^/]+)\/model$/);
  if (modelMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(modelMatch[1]!);
    const body = SetModelBody.parse(await readJson(req));
    const result = await deps.messageDeliverer.setModel(sessionId, body.model);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    // 换模型会写一条 assistant 记录进转录：补一拍探针，让「当前模型」尽快跟上。
    setTimeout(() => deps.interruptRefresher?.tick(), 1_500);
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 思考强度调整：宿主自己的 `/effort <档位>`（档位过 core 表词表白名单）----
  const effortMatch = pathname.match(/^\/sessions\/([^/]+)\/effort$/);
  if (effortMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(effortMatch[1]!);
    const body = SetEffortBody.parse(await readJson(req));
    const result = await deps.messageDeliverer.setEffort(sessionId, body.level);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    // 判据命中（宿主缓存热 + 有输出 + 档位变化）= 宿主会弹「Change effort level?」
    // 确认框：摆作答面——该框不发任何 hook 事件，不摆的话用户只能回终端按 1。
    if (result.confirmExpected && deps.questionTracker && deps.hookEvents) {
      const latest = deps.hookEvents.listBySession(sessionId, 1);
      const source = latest[latest.length - 1]?.source;
      if (isHarness(source)) {
        deps.questionTracker.setEventFace(
          sessionId,
          source,
          {
            key: `effort:switch:${body.level}`,
            header: 'Change effort level?',
            question:
              'Your next response will be slower and use more tokens. This conversation is cached ' +
              `for the current effort level. Switching to ${body.level} means the full history gets re-read.`,
            multiSelect: false,
            options: [
              { keys: ['1'], label: `Yes, switch to ${body.level}` },
              { keys: ['2'], label: 'No, go back' },
            ],
          },
          { effortLevel: body.level },
        );
      }
    }
    // `/effort` 是内建命令：hook 域零事件（无 UPS / 无 Stop），「已切换」的真相只在
    // 转录（下一轮 assistant 行的 effort 字段）——**返显只认确认到的事实**（用户裁决：
    // 与真实情况尽量一致，不做乐观帧）。忙会话命令排队、事实要等回合收尾才落，固定
    // 两拍可能都落空——改成 1.5s 起步的短间隔重试窗（最多 20 拍 / 30s，命中即停由
    // SnapshotRefresher 的指纹闸兜着：没读到新值不推帧）。
    for (let i = 0; i < 20; i++) {
      setTimeout(() => deps.effortRefresher?.tick(), 1_500 + i * 1_500);
    }
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 对话回退（/rewind 面板）：开面板 → 选条目 → 读回宿主选项 → 按选项提交 ----
  const rewindMatch = pathname.match(/^\/sessions\/([^/]+)\/rewind\/(open|prepare|commit|cancel|revert)$/);
  if (rewindMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(rewindMatch[1]!);
    const step = rewindMatch[2]!;
    if (step === 'open') {
      const result = await deps.messageDeliverer.rewindOpen(sessionId);
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error });
        return true;
      }
      sendJson(res, 200, result.view);
      return true;
    }
    if (step === 'cancel') {
      const result = await deps.messageDeliverer.rewindCancel(sessionId);
      sendJson(res, result.ok ? 200 : result.status, result.ok ? { ok: true } : { error: result.error });
      return true;
    }
    if (step === 'revert') {
      const body = RewindRevertBody.safeParse(await readJson(req));
      if (!body.success) {
        sendJson(res, 400, { error: 'Invalid rewind request' });
        return true;
      }
      const result = await deps.messageDeliverer.rewindRevert(sessionId, body.data.turnId);
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error });
        return true;
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (step === 'prepare') {
      const body = RewindPrepareBody.safeParse(await readJson(req));
      if (!body.success) {
        sendJson(res, 400, { error: 'Invalid rewind request' });
        return true;
      }
      const result = await deps.messageDeliverer.rewindPrepare(sessionId, body.data.index);
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error });
        return true;
      }
      sendJson(res, 200, { prompt: result.prompt, options: result.options });
      return true;
    }
    const body = RewindCommitBody.safeParse(await readJson(req));
    if (!body.success) {
      sendJson(res, 400, { error: 'Invalid rewind request' });
      return true;
    }
    const result = await deps.messageDeliverer.rewindCommit(sessionId, body.data.option);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, { ok: true, prompt: result.prompt, cleared: result.cleared });
    return true;
  }

  // ---- 阻塞问答：待答清单（AskUserQuestion / 计划确认 / 权限确认的实时状态）----
  if (pathname === '/messaging/questions' && req.method === 'GET') {
    if (!deps.questionTracker) {
      sendJson(res, 503, { error: 'Question tracking unavailable' });
      return true;
    }
    const questions = deps.questionTracker
      .snapshot()
      .filter((q) => projectInScope(deps.hookSessions?.getBySessionId(q.sessionId)?.projectId));
    sendJson(res, 200, { questions });
    return true;
  }

  // ---- 阻塞问答作答：选项下标 → harness 拼的键序 → 终端 pane（模态框只吃键盘）----
  const answerMatch = pathname.match(/^\/sessions\/([^/]+)\/answer$/);
  if (answerMatch && req.method === 'POST') {
    if (!deps.questionTracker || !deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Question tracking unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(answerMatch[1]!);
    let body: z.infer<typeof AnswerBody>;
    try {
      body = AnswerBody.parse(await readJson(req));
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
      return true;
    }
    const entry = deps.questionTracker.get(sessionId);
    if (!entry) {
      sendJson(res, 409, { error: 'Session has no pending question' });
      return true;
    }
    // effort 确认面：转录已出现目标档位 = 宿主已直切（框其实没弹，判据的近似项
    // 误摆）——键打进去会落成输入框里的字面字符，故不发键，只摘面。
    const level = entry.effortLevel;
    if (level && deps.sessionProbe?.currentEffort(sessionId) === level) {
      deps.questionTracker.markAnswered(sessionId);
      deps.effortRefresher?.tick();
      sendJson(res, 200, { ok: true, sessionId });
      return true;
    }
    const composed = composeAnswerAtoms(entry.questions, body.answers);
    if (!composed.ok) {
      sendJson(res, 400, { error: composed.error });
      return true;
    }
    const result = await deps.messageDeliverer.answer(sessionId, composed.atoms);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    // 乐观落位：作答成功即整条摘除（PostToolUse 到达照常再清一次）——防重复作答
    // 把键序打进已关的模态框、漏进输入框执行。
    deps.questionTracker.markAnswered(sessionId);
    // effort 面答完：档位返显只认转录事实（下一轮 assistant 行的 effort 字段），
    // 不落 stdout、也不做乐观帧——补一拍探针，事实到了自然跟上。
    if (level) deps.effortRefresher?.tick();
    sendJson(res, 200, { ok: true, sessionId });
    return true;
  }

  // ---- 旁路会话（claude = /btw）：问句经层② 终端打进 pane ----
  // 宿主侧问开着 skipTranscript，问与答**都不落盘**（面板历史只在宿主内存里），
  // 所以问句只有 weave 自己发过才知道——落 side_questions 是这条历史的唯一出处。
  const sideAskMatch = pathname.match(/^\/sessions\/([^/]+)\/side-question$/);
  if (sideAskMatch && req.method === 'POST') {
    if (!deps.messageDeliverer || !deps.sideQuestions) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(sideAskMatch[1]!);
    let body: z.infer<typeof SideQuestionBody>;
    try {
      body = SideQuestionBody.parse(await readJson(req));
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
      return true;
    }
    const result = await deps.messageDeliverer.askSideQuestion(sessionId, body.question);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    const row = deps.sideQuestions.repo.insert({
      sessionId,
      projectId: deps.hookSessions?.getBySessionId(sessionId)?.projectId ?? null,
      question: result.question,
    });
    sendJson(res, 200, { ok: true, sideQuestion: row });
    return true;
  }

  const sideListMatch = pathname.match(/^\/sessions\/([^/]+)\/side-questions$/);
  if (sideListMatch && req.method === 'GET') {
    if (!deps.sideQuestions) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(sideListMatch[1]!);
    const limitRaw = Number(url.searchParams.get('limit'));
    const beforeRaw = Number(url.searchParams.get('beforeId'));
    const rows = readSideQuestions(deps.sideQuestions, sessionId, {
      limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 20,
      beforeId: Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined,
    });
    sendJson(res, 200, { sideQuestions: rows });
    return true;
  }

  // 关闭旁路会话（web 弹窗退场时调）：TUI 的 /btw 面板还开着会一直吃键盘——
  // 恰发一记 Kitty 编码 Esc（closeSidePanel 单发、不走 interrupt 键梯子）。
  // 已有 pending 行被稳定窗 settle 关过就幂等（面板已关 = 这记无害，残余代价
  // 照旧口径：只打一次、不重试）。
  const sideCloseMatch = pathname.match(/^\/sessions\/([^/]+)\/side-question\/close$/);
  if (sideCloseMatch && req.method === 'POST') {
    if (!deps.messageDeliverer) {
      sendJson(res, 503, { error: 'Messaging subsystem unavailable' });
      return true;
    }
    const sessionId = decodeURIComponent(sideCloseMatch[1]!);
    const result = await deps.messageDeliverer.closeSidePanel(sessionId);
    // confirmed:false = 两枪 ESC 屏都没变（面板可能不在/ESC 被吞）：如实交前端提示。
    sendJson(
      res,
      result.ok ? 200 : result.status,
      result.ok ? { ok: true, confirmed: result.confirmed !== false } : { error: result.error },
    );
    return true;
  }

  return false;
}
