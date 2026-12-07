import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileExists } from '@weavecode/harness';
import { DEFAULT_PORT, getAuthPath, readDaemonState } from '@weavecode/server';
import { dashboardUrl } from './dashboard.js';
import type { Command } from '../parser.js';

/** 从 start 逐级上溯，返回首个含 `.weave` 目录的祖先（agent 的 cwd 可能是子目录）。 */
async function findManagedRoot(start: string): Promise<string | null> {
  let dir = path.resolve(start);
  for (;;) {
    if (await fileExists(path.join(dir, '.weave'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `.weave/config.yaml` 的 initVersion（缺省 null）。 */
async function readInitVersion(configPath: string): Promise<string | null> {
  try {
    const raw = await readFile(configPath, 'utf-8');
    const hit = raw.match(/^initVersion:\s*(\S+)/m);
    return hit ? hit[1]! : null;
  } catch {
    return null;
  }
}

/**
 * `weave env`：agent 的环境自证闸（herdr `HERDR_ENV` 的对应物）。回答
 * 「当前目录是不是 weave 托管项目、怎么连到本机 daemon」，JSON 输出供 agent 解析。
 * `managed=false` 时退出码 1——skill 可直接 `weave env || stop` 做守门。
 */
export const envCommand: Command = {
  name: 'env',
  description: 'cmd.env.desc',
  options: [
    {
      name: 'dir',
      short: 'd',
      description: 'flag.dir',
      type: 'string',
      default: process.cwd(),
    },
  ],

  async action(ctx) {
    const start = String(ctx.flags.dir ?? process.cwd());
    const root = await findManagedRoot(start);
    const port = readDaemonState()?.port ?? DEFAULT_PORT;
    const daemonUrl = dashboardUrl(port);

    if (!root) {
      console.log(JSON.stringify({ managed: false, daemon: { url: daemonUrl } }, null, 2));
      process.exitCode = 1;
      return;
    }
    const weaveDir = path.join(root, '.weave');
    const configPath = path.join(weaveDir, 'config.yaml');
    const tokenPath = path.join(weaveDir, 'token');
    const managed = (await fileExists(tokenPath)) || (await fileExists(configPath));
    const authPath = getAuthPath();
    console.log(
      JSON.stringify(
        {
          managed,
          projectRoot: root,
          configPath: (await fileExists(configPath)) ? configPath : null,
          tokenPath: (await fileExists(tokenPath)) ? tokenPath : null,
          initVersion: await readInitVersion(configPath),
          daemon: { url: daemonUrl },
          // 本机令牌文件（x-weave-local 头的取数处）：weave-relay 等 skill 的
          // daemon HTTP 调用据此构造认证头，不另猜路径。
          authPath,
        },
        null,
        2,
      ),
    );
    if (!managed) process.exitCode = 1;
  },
};
