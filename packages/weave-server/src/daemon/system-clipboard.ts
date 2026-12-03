import { statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readBody, sendJson } from './http.js';

/**
 * 系统剪贴板的「复制文件」面（本机访问专属）：daemon 与浏览器同机时，把文件
 * 按 OS 剪贴板的文件格式写入（win32 = CF_HDROP），粘贴进聊天/资源管理器即
 * 文件本体——浏览器剪贴板协议写不进这个格式，这步只能后端代笔。
 * 判据 = 请求来源 loopback（服务端权威判）：异机访问时写到的不是用户手边的
 * 剪贴板，调用方应回落浏览器剪贴板。
 */

/** 请求是否来自本机浏览器（127.0.0.1 / ::1 / v4-mapped）。 */
export function isLoopbackRemote(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * `POST …/file/copy` 的公共实现：loopback 闸 → body 解析 → 调用方各自定基
 * （session 证据闸 / project containment 是两套闸，归各自路由）→ stat → 写剪贴板。
 * 返回 true = 本路由认领。
 */
export async function handleFileCopyRoute(
  req: IncomingMessage,
  res: ServerResponse,
  resolveAbs: (rel: string) => { abs: string } | { status: number; error: string },
): Promise<boolean> {
  if (!isLoopbackRemote(req)) {
    sendJson(res, 409, { error: 'Not local: clipboard write must happen on the machine running the browser', local: false });
    return true;
  }
  let body: { path?: unknown };
  try {
    body = JSON.parse(await readBody(req)) as { path?: unknown };
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON body' });
    return true;
  }
  const rel = typeof body.path === 'string' ? body.path.trim() : '';
  if (!rel) {
    sendJson(res, 400, { error: 'Missing "path"' });
    return true;
  }
  const located = resolveAbs(rel);
  if ('error' in located) {
    sendJson(res, located.status, { error: located.error });
    return true;
  }
  let st;
  try {
    st = statSync(located.abs);
  } catch {
    sendJson(res, 404, { error: 'Path not found' });
    return true;
  }
  if (!st.isFile()) {
    sendJson(res, 404, { error: 'Not a file' });
    return true;
  }
  try {
    await copyFileToSystemClipboard(located.abs);
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Clipboard write failed' });
    return true;
  }
  sendJson(res, 200, { ok: true, local: true });
  return true;
}

function run(cmd: string, args: string[], input?: string, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('clipboard command timeout'));
    }, timeoutMs);
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`clipboard exit ${code}: ${err.slice(0, 200)}`));
    });
    if (input !== undefined) child.stdin.end(input, 'utf8');
    else child.stdin.end();
  });
}

/** 把一个本地文件按文件格式写进系统剪贴板（粘贴即文件本体）。 */
export async function copyFileToSystemClipboard(abs: string): Promise<void> {
  if (process.platform === 'win32') {
    // Set-Clipboard -Path = CF_HDROP；路径走 stdin 免引号转义
    await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Path ([Console]::In.ReadToEnd().Trim())'],
      abs,
    );
    return;
  }
  if (process.platform === 'darwin') {
    const lit = abs.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await run('osascript', ['-e', `set the clipboard to (read (POSIX file "${lit}") as «class furl»)`]);
    return;
  }
  // linux/BSD：xclip 摆 uri-list（Nautilus 等文件管理器与多数应用认它）
  await run('xclip', ['-selection', 'clipboard', '-t', 'text/uri-list', '-i'], `file://${encodeURI(abs)}`);
}
