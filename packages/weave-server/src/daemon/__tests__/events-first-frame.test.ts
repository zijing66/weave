import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { weaveRequestHandler, type WeaveServerDeps } from '../server.js';
import { DataBus } from '../data-bus.js';
import { SseHub } from '../sse-hub.js';

/** 读 SSE 流直到出现目标帧（超时交给用例时限）。 */
function readUntil(port: number, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/events' }, (res) => {
        let buf = '';
        res.on('data', (d: Buffer) => {
          buf += d.toString();
          if (!buf.includes(marker)) return;
          res.destroy();
          resolve(buf);
        });
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

describe('GET /events 新客户端首帧', () => {
  it('未建档实例快照无条件补一帧：刷新页面后启动条目不等下一次实例起停', async () => {
    const dataBus = new DataBus();
    const server = http.createServer(
      weaveRequestHandler({
        dataBus,
        sseHub: new SseHub({ dataBus }),
        agentInstancesSnapshotOf: () => ({ instances: [{ id: 'wvi-1' }] }),
      } as unknown as WeaveServerDeps),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const body = await readUntil(port, '"agentInstances"');
      expect(body).toContain(
        '{"type":"push","key":"agentInstances","payload":{"instances":[{"id":"wvi-1"}]}}',
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
