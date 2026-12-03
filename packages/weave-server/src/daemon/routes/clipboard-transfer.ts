import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { WeaveServerDeps } from '../server.js';
import { readJson, sendJson } from '../http.js';
import { clipboardTransferService } from '../clipboard-transfer.js';

/**
 * 传输服务（右下浮球「发送接收」页）：SCP/USCP 经可插拔通路摆渡文件。
 * 引擎与介质注册表在 daemon/clipboard-transfer.ts；本路由只做参数校验与快照透出。
 */

const SendBody = z.object({
  mediumId: z.string().min(1).max(64),
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(127),
  dataBase64: z.string().min(1),
  mode: z.enum(['SCP', 'USCP']).optional(),
  chunkSize: z.number().int().positive().optional(),
  reliability: z.enum(['udp', 'tcp']).optional(),
  windowSize: z.number().int().min(1).max(64).optional(),
});

const ListenBody = z.object({
  mediumId: z.string().min(1).max(64),
  mode: z.enum(['SCP', 'USCP']).optional(),
  dir: z.string().min(1).max(1024).optional(),
});

const ResendBody = z.object({
  mediumId: z.string().min(1).max(64),
  transferId: z.string().min(1).max(128),
  fromSeq: z.number().int().min(0),
});

export async function handleClipboardTransferRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  _deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith('/clipboard-transfer')) return false;

  if (pathname === '/clipboard-transfer/status' && req.method === 'GET') {
    sendJson(res, 200, clipboardTransferService.snapshot());
    return true;
  }

  if (pathname === '/clipboard-transfer/mediums' && req.method === 'GET') {
    sendJson(res, 200, { mediums: clipboardTransferService.mediumList() });
    return true;
  }

  if (pathname === '/clipboard-transfer/send' && req.method === 'POST') {
    try {
      const body = SendBody.parse(await readJson(req));
      // 发送是长动作（逐块节流写通路），不等完成即回账——前端轮询 status。
      void clipboardTransferService.sendFile(body).catch(() => {});
      sendJson(res, 202, { accepted: true });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    }
    return true;
  }

  if (pathname === '/clipboard-transfer/cancel' && req.method === 'POST') {
    try {
      const body = z.object({ mediumId: z.string().min(1).max(64) }).parse(await readJson(req));
      clipboardTransferService.cancelSend(body.mediumId);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    }
    return true;
  }

  if (pathname === '/clipboard-transfer/listen' && req.method === 'POST') {
    try {
      const body = ListenBody.parse((await readJson(req).catch(() => ({}))) as unknown);
      clipboardTransferService.startListening(body.mediumId, body.mode ?? 'SCP', body.dir);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    }
    return true;
  }

  if (pathname === '/clipboard-transfer/stop' && req.method === 'POST') {
    try {
      const body = z.object({ mediumId: z.string().min(1).max(64) }).parse(await readJson(req));
      clipboardTransferService.stopListening(body.mediumId);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    }
    return true;
  }

  if (pathname === '/clipboard-transfer/resend' && req.method === 'POST') {
    try {
      const body = ResendBody.parse(await readJson(req));
      void clipboardTransferService
        .resend(body.mediumId, body.transferId, body.fromSeq)
        .catch(() => {});
      sendJson(res, 202, { accepted: true });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid body' });
    }
    return true;
  }

  return false;
}
