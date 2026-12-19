import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SseFrameOut } from './sse-hub.js';
import type { WeaveServerDeps } from './server-deps.js';

/** SSE 心跳间隔：比常见代理的 30~60s 空闲超时短一截，且远小于前端判死阈值。 */
const SSE_HEARTBEAT_MS = 25_000;

/** Upgrade a response to an SSE stream fed by the shared hub.
 *  `skipOnAttach` = 不触发首连快照回调（dashboard 的分块历史对 pane 毫无用处，
 *  白查一趟库）；`sessionIds` = 逐会话出站过滤（对话窗自己的内容流）。 */
export function handleSse(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  url: URL,
  opts: { skipOnAttach?: boolean; sessionIds?: string[] } = {},
): void {
  const hub = deps.sseHub;
  if (!hub || (!deps.watch && !deps.hookBus && !deps.dataBus)) {
    res.statusCode = 503;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'Event stream unavailable' }));
    return;
  }
  // 断线重连的 offset：自己新建连接时带 `?since=`；浏览器在**同一个** EventSource 上
  // 自带的重连会带 Last-Event-ID——那条比查询串新（它就记在这条对象身上），优先认它，
  // 否则重连会从旧 offset 开始重放已经收过的帧（toast 弹两遍）。
  const header = req.headers['last-event-id'];
  const since =
    (Array.isArray(header) ? header[0] : header) ?? url.searchParams.get('since') ?? null;
  const replay = hub.replay(since);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');
  // 心跳：中间的代理与移动网络会**静默**掐断空闲流——浏览器那边既不报错也不重连，
  // dashboard 就停在旧帧上直到刷新页面（实机见过：面板一直挂着「已发出」，刷新才
  // 正常）。定期写一帧让「没数据」与「断了」在客户端可分辨，前端据此判死重建
  // （见 web/src/lib/sse.ts）。心跳不带 id：它不是数据帧，不该挪客户端的 offset。
  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify({ type: 'ping' })}\n\n`);
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref?.();

  // 漏掉的帧补不回来（纪元变了 / 缓冲越界 / 中断期间没人在听）：先告诉前端整页重来。
  if (replay.gap) res.write(`data: ${JSON.stringify({ type: 'resync' })}\n\n`);
  // 出站谓词：逐会话连接只放行这些会话的 hook 帧（push/invalidate 是全局键，照发——
  // 弹出窗的行补丁与失效信号全靠它们）。全量连接恒真。
  const sidSet = opts.sessionIds && opts.sessionIds.length > 0 ? new Set(opts.sessionIds) : null;
  const outbound = (frame: SseFrameOut): boolean => {
    if (!sidSet) return true;
    try {
      const parsed = JSON.parse(frame.data) as { type?: string; sessionId?: string | null };
      if (parsed.type !== 'hook') return true;
      return parsed.sessionId != null && sidSet.has(parsed.sessionId);
    } catch {
      return false;
    }
  };
  for (const frame of replay.frames) {
    try {
      if (outbound(frame)) {
        res.write(`id: ${frame.id}\ndata: ${frame.data}\n\n`);
      }
    } catch {
      // 坏帧丢掉（写盘侧保证合法 JSON，这里只是对齐分发侧的宽容）
    }
  }

  // 先接上实时流再补快照：补发与订阅之间不许有空档，否则那一拍的新帧会漏。
  // 背压：res.write 假成功——客户端停滞（手机挂起/代理零窗口）时 socket 不报错
  // 也不 close，node 内核缓冲无界堆积（2026-11-23 OOM：daemon 跑一天 heap 4GB
  // 打满，停滞 SSE 连接 ≈3.5GB/天/条）。超限 = 这条流已不可信，直接断，
  // 浏览器 EventSource 自会带着 Last-Event-ID 重连（补不齐走 resync 整页重来）。
  const SSE_CLIENT_BUFFER_LIMIT = 8 * 1024 * 1024;
  const unsubscribe = hub.subscribe((frame) => {
    try {
      if (!outbound(frame)) return;
    } catch {
      // 同上：写不出去的帧不会比能写出的多信息
    }
    if (res.writableLength > SSE_CLIENT_BUFFER_LIMIT) {
      res.destroy();
      return;
    }
    res.write(`id: ${frame.id}\ndata: ${frame.data}\n\n`);
  });

  // 新客户端补一份在途消息角标快照：推送只在变化时发，首帧不该等到下一次消息事件。
  if (!opts.skipOnAttach) {
    deps.inflightRefresher?.onSubscriberJoin();
    // 终端角标同理：先补上次快照（无则跳过），再后台对一次账补差量——前端零轮询。
    deps.terminalRefresher?.onSubscriberJoin();
    // 预览目标角标/选择器同一份快照：新客户端先补上次快照，再后台对账。
    deps.previewRefresher?.onSubscriberJoin();
    // 项目行更新角标：补一份绝对值快照（含 0），页面一打开即准确，不必等 hover。
    deps.updatesRefresher?.onSubscriberJoin();
    // launch 角标：快照查询毫秒级，直接现算一帧（值变传播归周期刷新器）。
    if (deps.launchLiveSnapshotOf) {
      try {
        hub.push({ type: 'push', key: 'launchLive', payload: deps.launchLiveSnapshotOf() });
      } catch {
        // 快照失败不拦接入（下个周期自会补）
      }
    }
    // 未建档实例的启动条目同理：刷新页面后条目不该等到下一次实例起停才回来。
    if (deps.agentInstancesSnapshotOf) {
      try {
        hub.push({ type: 'push', key: 'agentInstances', payload: deps.agentInstancesSnapshotOf() });
      } catch {
        // 快照失败不拦接入（下个周期自会补）
      }
    }
  }

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

