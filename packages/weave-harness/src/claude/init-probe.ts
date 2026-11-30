import { spawn } from 'node:child_process';
import { homedir as osHomedir } from 'node:os';
import { claudeCommandLine } from './plugins.js';

/**
 * 宿主 init 探针：`claude -p --output-format stream-json --verbose` 首条
 * system/init 消息携带本轮会话实际生效的命令与 skill 全集（`slash_commands`
 * = 可敲的 `/` 名单，含内置 skill 与插件命令；`terminal_slash_commands` =
 * TUI 专属本地命令）。读到该行即杀进程——不进模型回合，实测 ~8s。
 *
 * 这是内置 skill 清单的**唯一实时信源**（BUILTINS 快照只盖内置斜杠命令，
 * 内置 skill 没有目录可扫、CLI 无独立子命令）；探针失败静默回落快照。
 */

export interface InitProbe {
  slashCommands: string[];
  terminalSlashCommands: string[];
}

const PROBE_TIMEOUT_MS = 30_000;

/** 跨探针共享的缓存（commands 面 60s TTL 短缓存之外的慢账）：TTL 6h——名单只随
 *  宿主升级/插件启停变；daemon 重启即失忆可接受（下一条消息触发重探）。 */
const CACHE_TTL_MS = 6 * 60 * 60_000;
let cache: { at: number; probe: InitProbe } | null = null;
let inflight: Promise<InitProbe | null> | null = null;
/** 成功落账时的旁路持久化（server 注入：写 cache 档账面，重启后免重探）。 */
let persist: ((probe: InitProbe) => void) | null = null;

/** 注入持久化口（daemon 装配时调一次）。 */
export function onInitProbePersisted(fn: (probe: InitProbe) => void): void {
  persist = fn;
}

export function cachedInitProbe(): InitProbe | null {
  return cache && Date.now() - cache.at < CACHE_TTL_MS ? cache.probe : null;
}

/** 测试注入口：直接落账（绕过真探针）。 */
export function seedInitProbe(probe: InitProbe): void {
  cache = { at: Date.now(), probe };
}

/** 探一次（带缓存与单飞）；失败回 null，不抛——调用方回落快照。 */
export function probeInit(deps: { bin?: string } = {}): Promise<InitProbe | null> {
  const hit = cachedInitProbe();
  if (hit) return Promise.resolve(hit);
  if (inflight) return inflight;
  inflight = run(deps.bin)
    .then((probe) => {
      if (probe) {
        cache = { at: Date.now(), probe };
        try {
          persist?.(probe);
        } catch {
          /* 账面失败不影响内存账 */
        }
      }
      return probe;
    })
    .catch(() => null)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function run(bin?: string): Promise<InitProbe | null> {
  return new Promise((resolve) => {
    const win = process.platform === 'win32';
    const args = ['-p', 'init-probe', '--output-format', 'stream-json', '--verbose', '--max-turns', '1'];
    const child = spawn(
      win ? process.env['ComSpec'] || 'cmd.exe' : (bin ?? 'claude'),
      win ? ['/d', '/s', '/c', claudeCommandLine(args)] : args,
      {
        windowsHide: true,
        windowsVerbatimArguments: win,
        cwd: osHomedir(),
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    let done = false;
    const finish = (probe: InitProbe | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeAllListeners();
      child.stdout?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        if (process.platform === 'win32' && child.pid !== undefined) {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
            windowsHide: true,
            stdio: 'ignore',
          }).unref();
        }
      }
      resolve(probe);
    };
    const timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (done) return;
      buf += chunk;
      for (let nl: number; (nl = buf.indexOf('\n')) !== -1; ) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.includes('"subtype":"init"')) continue;
        try {
          const row = JSON.parse(line) as {
            slash_commands?: unknown;
            terminal_slash_commands?: unknown;
          };
          const slash = Array.isArray(row.slash_commands)
            ? row.slash_commands.filter((v): v is string => typeof v === 'string')
            : [];
          if (slash.length === 0) continue;
          const terminal = Array.isArray(row.terminal_slash_commands)
            ? row.terminal_slash_commands.filter((v): v is string => typeof v === 'string')
            : [];
          finish({ slashCommands: slash, terminalSlashCommands: terminal });
        } catch {
          /* 坏行跳过 */
        }
        return;
      }
    });
    child.on('error', () => finish(null));
  });
}
