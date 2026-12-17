import { homedir } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import { HARNESS_DRIVERS } from '@weavecode/harness';
import { sendJson } from '../http.js';
import { readBodyJson } from './shared.js';

/**
 * 认证/连通活检测路由（配置页步二折叠条展开时消费）：target = official / gateway。
 * 返回 true = 本路由认领。
 */
export async function handleConfigAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (pathname !== '/harness-config/auth-check' || req.method !== 'POST') return false;

  // --- 认证/连通活检测（配置页步二折叠条展开时消费）：target = official / gateway。
  // 真探针归 harness authProbe 的 checkOfficial/checkGateway（真发一枪 + 落盘判据），
  // server 只转发；面缺席或能力位关 = 404（web 按声明位不渲染检测行）。
  const body = await readBodyJson(req);
  if (!body) {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return true;
  }
  const harness = body['harness'];
  if (!isHarness(harness)) {
    sendJson(res, 400, { error: 'Unknown harness' });
    return true;
  }
  const probe = HARNESS_DRIVERS[harness].authProbe;
  const target = body['target'] === 'gateway' ? 'gateway' : 'official';
  const check = target === 'gateway' ? probe?.checkGateway : probe?.checkOfficial;
  if (!check) {
    sendJson(res, 404, { error: '该 harness 无此检测面' });
    return true;
  }
  try {
    sendJson(res, 200, await check({ homedir: homedir() }));
  } catch (err) {
    sendJson(res, 502, { error: (err as Error).message });
  }
  return true;
}
