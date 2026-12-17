import { randomUUID } from 'node:crypto';
import { sendToChannel } from './notify-channels.js';
import { postJson, type WebhookResult } from './handlers/webhook.js';
import type { createDecisionKernel } from './decision-kernel.js';
import {
  DELIVERY_RETRY_DELAY_MS,
  INBOX_READY_WAIT_MS,
  MEMORY_WORTH_CONDITION,
  VERDICT_MAX_CHARS,
  judgeUpstreamOf,
  type DeliverInput,
  type OrchestrationEngineDeps,
  type RecordInput,
  type Runtime,
} from './orchestration-support.js';

/** 投递子系统消费的引擎面（引擎自身实现；抽成接口避免循环依赖）。 */
export interface DeliveryHost {
  readonly deps: Pick<
    OrchestrationEngineDeps,
    | 'deliverer'
    | 'retryDelayMs'
    | 'postJsonImpl'
    | 'deferWhenUserPresent'
    | 'decisionModel'
    | 'supportsExtract'
    | 'deliverVerdict'
    | 'channelById'
    | 'sendToChannelImpl'
  >;
  record(rt: Runtime, input: RecordInput): void;
  checkBudget(rt: Runtime): void;
  aliveOf(sessionId: string): boolean | null;
  ensureOpenOnce(sessionId: string): Promise<{ ok: true; ack?: 'session-start' | 'registry' } | { ok: false; error: string }>;
  userPresent(sessionId: string): boolean;
  kernelOf(): ReturnType<typeof createDecisionKernel>;
  takeFork(rt: Runtime): boolean;
}

/**
 * 投一次（带一次退避重试）：session 目标判活（死则拉起并按需等 inbox 凭据）、
 * 送达（含入队）才计入待回；webhook 出口直接出站 POST、不判活不入 pending
 * （它不会回话）。返回是否真的送达（调用方据此决定要不要等它下一轮）。
 */
export async function deliverEdge(
  host: DeliveryHost,
  rt: Runtime,
  input: DeliverInput,
  ): Promise<boolean> {
  const first = await deliverOnce(host, rt, input);
  if (first || !rt.running) return first;
  // 瞬态故障（终端未就绪/中继抖动）一次退避重试——评审：失败即断支太脆。
  // 只重试「投递动作失败」，判死拉不起/正文空这类确定性失败不重试。
  await new Promise((resolve) => setTimeout(resolve, host.deps.retryDelayMs ?? DELIVERY_RETRY_DELAY_MS));
  if (!rt.running) return false;
  return deliverOnce(host, rt, input);
}

async function deliverOnce(
  host: DeliveryHost,
  rt: Runtime,
  input: DeliverInput,
  ): Promise<boolean> {
    rt.inflight++;
    try {
      if (!rt.running) return false;
      const target = rt.nodes.find((n) => n.id === input.to);
      if (!target) {
        host.record(rt, { ...input, ok: false, error: 'target node is not in the snapshot' });
        return false;
      }
      if (target.kind === 'webhook') {
        const result = target.channelId
          ? await deliverViaChannel(host, target.channelId, rt, input)
          : await (host.deps.postJsonImpl ?? postJson)(target.url ?? '', target.secret, {
              orchestrationName: rt.name,
              runId: rt.id,
              from: input.from,
              text: input.text,
              at: new Date().toISOString(),
            });
        if (!rt.running) return false;
        rt.deliveries++;
        host.record(rt, { ...input, ok: result.ok, ...(result.ok ? {} : { error: result.error }) });
        host.checkBudget(rt);
        return result.ok;
      }
      if (target.kind === 'memory') {
        return deliverVerdictOnce(host, rt, input);
      }
      // 正文空：没有可送的东西，照样记一笔失败（不投空消息）。
      if (!input.text.trim()) {
        host.record(rt, { ...input, ok: false, error: 'edge has no message' });
        return false;
      }
      // 人在场闸（评审：层②击键直进输入框会打断手输的用户；默认关）：目标
      // 闲着且用户近期在场（刚看完/正要打字）→ 本拍不投，挂一条占位 pending
      // ——用户的下一次回合完成会消费它（届时再真投，搭车）；无人值守照常直投。
      // 返回 true（已处理）：不进重试、不计 deliveries。
      if (host.deps.deferWhenUserPresent && host.userPresent(input.to)) {
        const deferred = rt.state.pending[input.to] ?? [];
        deferred.push({ messageId: `defer-${randomUUID()}`, at: new Date().toISOString() });
        rt.state.pending[input.to] = deferred;
        host.record(rt, {
          from: input.from,
          to: input.to,
          edgeId: input.edgeId,
          ok: true,
          stage: 'defer',
        });
        return true;
      }
      if (host.aliveOf(input.to) === false) {
        const begun = Date.now();
        const opened = await host.ensureOpenOnce(input.to);
        if (!rt.running) return false;
        // 拉起是独立的一步：成功/失败都单独落一条事件（stage=ensure），画布能看见
        host.record(rt, {
          from: '',
          to: input.to,
          edgeId: input.edgeId,
          ok: opened.ok,
          stage: 'ensure',
          ms: Date.now() - begun,
          ...(opened.ok ? {} : { error: opened.error }),
        });
        if (!opened.ok) {
          host.record(rt, {
            ...input,
            ok: false,
            error: `target session is not open: ${opened.error}`,
          });
          return false;
        }
        // 编排拉起（第二源）：登记走投递器的诱导登记单点（后续 send 成功会再
        // 登记一次，幂等——拉起成功但投递失败时这里兜底留下登记）。
        host.deps.deliverer.registerInduction(input.to);
        // 刚从冷启动拉起来的会话：凭据随它的首个 hook 事件才上报，而层①-a 直投
        // 比中继快三个数量级（86ms vs 一个 headless 子进程）——值得等这一小会儿。
        // 等不到只是回落，不挡投递。
        await host.deps.deliverer.awaitInboxReady?.(input.to, INBOX_READY_WAIT_MS);
        if (!rt.running) return false;
      }
      const result = await host.deps.deliverer.send({
        toSessionId: input.to,
        text: input.text,
        mode: 'prompt',
        fromKind: 'dashboard',
        origin: 'orchestration',
      });
      if (!rt.running) return false;
      if (!result.ok) {
        host.record(rt, { ...input, ok: false, error: result.error });
        return false;
      }
      if (result.status === 'failed') {
        const msg = result.message;
        host.record(rt, {
          ...input,
          ok: false,
          error: msg.error ?? (msg.reason === 'offline' ? 'target session is offline' : 'delivery failed'),
        });
        return false;
      }
      const pending = rt.state.pending[input.to] ?? [];
      pending.push({ messageId: result.messageId, at: new Date().toISOString() });
      rt.state.pending[input.to] = pending;
      rt.deliveries++;
      host.record(rt, { ...input, ok: true });
      host.checkBudget(rt);
      return true;
    } catch (err) {
      host.record(rt, { ...input, ok: false, error: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      rt.inflight--;
    }
}

/**
 * 记忆出口（批 3，2026-11-12）：判提合一写**这个项目自己的**记忆文件——
 * 「值不值得留」廉闸（决策模型 P≤0.3 连 fork 都不烧；判不准走组合 fork 与
 * 判决文本一次出）拦下流水账，放行的产出站立规则文风判决经写盘面落
 * CLAUDE.local.md / AGENTS.md 认领区块。模型与 fork 都不在 = 不判，正文原样
 * 落盘（挂记忆节点本身就是要记）。拦下不是错误：记 stage:memory 落痕、
 * run 照常收尾；写盘失败才走投递重试那一次。
 */
async function deliverVerdictOnce(
  host: DeliveryHost,
  rt: Runtime,
  input: DeliverInput,
  ): Promise<boolean> {
    const text = input.text.trim();
    if (!text) {
      host.record(rt, { ...input, ok: false, error: 'memory exit has no content' });
      return false;
    }
    // 载荷型入口（webhook/trigger 直连记忆）没有上游会话可 fork——只剩决策
    // 模型快裁那一路；两条都不在就不判（见上：挂节点即意图）。
    const canJudge =
      host.deps.decisionModel != null ||
      (input.from ? (host.deps.supportsExtract?.(input.from) ?? false) : false);
    let verdict = text.slice(0, VERDICT_MAX_CHARS);
    if (canJudge) {
      const outcomes = await host.kernelOf().evaluateBatch({
        sessionId: input.from,
        items: [
          {
            key: input.to,
            condition: MEMORY_WORTH_CONDITION,
            summarize:
              `Distill the delivery below into one standing-rule verdict for this project's memory file: ` +
              `1-3 imperative lines, same language as the delivery, no dates or filler.\n\nDelivery:\n${text}`,
          },
        ],
        upstream: judgeUpstreamOf(text).text,
        forkGate: () => host.takeFork(rt),
      });
      if (!rt.running) return false;
      const outcome = outcomes.get(input.to);
      if (outcome && !outcome.ok) {
        rt.deliveries++;
        host.record(rt, {
          ...input,
          ok: true,
          stage: 'memory',
          ...(outcome.source ? { source: outcome.source } : {}),
          detail: outcome.detail ?? outcome.reason ?? 'verdict not worth keeping — skipped',
        });
        host.checkBudget(rt);
        return true;
      }
      if (outcome?.summary) verdict = outcome.summary.slice(0, VERDICT_MAX_CHARS);
    }
    const result = host.deps.deliverVerdict
      ? await host.deps.deliverVerdict({ projectId: rt.projectId, text: verdict })
      : { ok: false as const, files: [] as string[], error: 'memory exit not wired' };
    if (!rt.running) return false;
    rt.deliveries++;
    host.record(rt, {
      ...input,
      ok: result.ok,
      stage: 'memory',
      ...(result.ok
        ? {
            detail:
              result.files.join(', ') + (result.error ? ` — partial: ${result.error}` : ''),
          }
        : { error: result.error ?? 'verdict delivery failed' }),
    });
    host.checkBudget(rt);
    return result.ok;
}

/** 出口 webhook 选了已登记通道：查通道 → 按平台格式发（查无/禁用 = 失败，走重试一次）。 */
async function deliverViaChannel(
  host: DeliveryHost,
  channelId: string,
  rt: Runtime,
  input: DeliverInput,
  ): Promise<WebhookResult> {
    const channel = host.deps.channelById?.(channelId);
    if (!channel || !channel.enabled) {
      return { ok: false, status: 'failed', error: 'notify channel not found or disabled' };
    }
    return (host.deps.sendToChannelImpl ?? sendToChannel)(
      channel,
      { title: `weave · ${rt.name}`, body: input.text },
    );
}

