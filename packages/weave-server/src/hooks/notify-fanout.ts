import type { HookEventBus } from './bus.js';
import { notifyPayloadFor } from './push-notify.js';
import { sendToChannel, type NotifyPayload } from './notify-channels.js';
import type { WebhookResult } from './handlers/webhook.js';
import type { NotifyChannelRepository, NotifyChannelRow } from '../repositories/notify-channels.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { ProjectRepository } from '../repositories/projects.js';

/**
 * 外发提醒扇出：把与 Web Push 同一份载荷（`notifyPayloadFor`）发给解析出的
 * 通道集。逐通道隔离失败、绝不抛回总线（hooks 非阻塞不变式）；不自动禁用通道
 * ——禁用是管理决策，诊断交给设置页的「测试发送」。
 */

/**
 * 通知通道选择的级联解析唯一单点：会话级选择非空（含 [] = 不发）直接生效，
 * 否则落项目级，两级都没有（null）= 全部启用通道。返回 null = 全部启用；
 * [] = 不发；[id…] = 只发这些。失效通道 id 由调用方对启用集取交集剔除。
 */
export function resolveNotifyChannelIds(
  sessionSel: string[] | null | undefined,
  projectSel: string[] | null | undefined,
): string[] | null {
  if (sessionSel != null) return sessionSel;
  if (projectSel != null) return projectSel;
  return null;
}

/**
 * 应用通道目标群的级联解析（与会话/项目选择同源）：会话覆盖 → 项目 → null。
 * 目标群只按项目/会话级指定，通道本身只存认证；缺目标由发送侧报错。
 */
export function resolveNotifyTarget(
  channelId: string,
  sessionTargets: Record<string, string> | null | undefined,
  projectTargets: Record<string, string> | null | undefined,
): string | null {
  return sessionTargets?.[channelId] ?? projectTargets?.[channelId] ?? null;
}

export class NotifyFanout {
  constructor(
    private readonly deps: {
      channels: Pick<NotifyChannelRepository, 'listEnabled'>;
      bus: HookEventBus;
      labelOf: (sessionId: string) => string;
      /** 通道选择级联的两个来源；缺省（测试旧签名）= 全部启用通道。 */
      sessions?: Pick<SessionRepository, 'getBySessionId'>;
      projects?: Pick<ProjectRepository, 'getById'>;
      /** 发送函数（测试注入）；缺省 sendToChannel。 */
      sendImpl?: (
        channel: Pick<NotifyChannelRow, 'kind' | 'config'>,
        payload: NotifyPayload,
        fetchImpl?: typeof fetch,
        target?: string | null,
      ) => Promise<WebhookResult>;
      fetchImpl?: typeof fetch;
    },
  ) {
    deps.bus.subscribe((message) => this.onBus(message));
  }

  private onBus(message: Parameters<HookEventBus['emit']>[0]): void {
    try {
      const payload = notifyPayloadFor(message, this.deps.labelOf);
      if (!payload) return;
      const channels = this.channelsFor(message);
      if (channels.length === 0) return;
      void this.fanAll(channels, payload);
    } catch {
      // 订阅回调绝不能把异常带进 emit（ingest 路径）
    }
  }

  /** 本帧该走哪些通道：按帧里的会话（watch.fired → 目标会话）过级联选择，
   *  应用通道同时解析目标群（会话覆盖 → 项目）。 */
  private channelsFor(
    message: Parameters<HookEventBus['emit']>[0],
  ): Array<{ channel: NotifyChannelRow; target: string | null }> {
    const enabled = this.deps.channels.listEnabled();
    const sessionId =
      message.kind === 'watch.fired'
        ? message.targetSessionId
        : message.kind === 'question.pending' || message.kind === 'extension.failed'
          ? message.sessionId
          : null;
    const session = sessionId && this.deps.sessions ? this.deps.sessions.getBySessionId(sessionId) : undefined;
    const project =
      session?.projectId != null && this.deps.projects
        ? this.deps.projects.getById(session.projectId)
        : undefined;
    const sel = resolveNotifyChannelIds(session?.notifyChannelIds, project?.notifyChannelIds);
    const picked = sel === null ? enabled : sel.length === 0 ? [] : enabled.filter((c) => sel.includes(c.id));
    return picked.map((channel) => ({
      channel,
      target: resolveNotifyTarget(channel.id, session?.notifyTargets, project?.notifyTargets),
    }));
  }

  private async fanAll(
    channels: Array<{ channel: NotifyChannelRow; target: string | null }>,
    payload: NotifyPayload,
  ): Promise<void> {
    for (const { channel, target } of channels) {
      try {
        const result = await (this.deps.sendImpl ?? sendToChannel)(
          channel,
          payload,
          this.deps.fetchImpl,
          target,
        );
        if (!result.ok) {
          console.warn(`[weave] notify channel ${channel.name} failed: ${result.error ?? result.status}`);
        }
      } catch (err) {
        console.warn(
          `[weave] notify channel ${channel.name} threw: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }
}
