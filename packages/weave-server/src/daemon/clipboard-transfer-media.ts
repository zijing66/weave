import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ScpClipboard } from '@weavecode/transport';
import { dataRoots } from '../db/paths.js';

/** 系统剪贴板（win32 走 PowerShell）。 */
export class PowerShellClipboard implements ScpClipboard {
  private static run(args: string[], input?: string, timeoutMs = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ...args], {
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('clipboard command timeout'));
      }, timeoutMs);
      child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(`clipboard exit ${code}: ${err.slice(0, 200)}`));
      });
      if (input !== undefined) {
        child.stdin.end(input, 'utf8');
      } else {
        child.stdin.end();
      }
    });
  }

  async readText(): Promise<string> {
    const raw = await PowerShellClipboard.run(['[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard']);
    return raw.replace(/\r?\n$/, '');
  }

  async writeText(text: string): Promise<void> {
    await PowerShellClipboard.run(
      ['[Console]::InputEncoding=[Text.Encoding]::UTF8; $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t'],
      text,
    );
  }
}

/** 共享文件夹介质：一消息一文件（VMware/Horizon 共享目录即通路）。 */
export class FolderClipboard implements ScpClipboard {
  private seen = new Set<string>();
  private seq = 0;
  constructor(readonly dir: string) {}

  async writeText(text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    // 名字前缀时间戳 + 单调序号：同毫秒多写也保序（readText 按名排序即按写入序）
    const name = `msg-${Date.now().toString(36)}-${(this.seq++).toString(36).padStart(6, '0')}.txt`;
    await writeFile(path.join(this.dir, name), text, 'utf8');
  }

  async readText(): Promise<string> {
    let names: string[] = [];
    try {
      names = (await readdir(this.dir)).filter((n) => n.endsWith('.txt')).sort();
    } catch {
      return '';
    }
    for (const n of names) {
      if (this.seen.has(n)) continue;
      this.seen.add(n);
      try {
        return await readFile(path.join(this.dir, n), 'utf8');
      } catch {
        continue;
      }
    }
    return '';
  }
}

/** 介质注册表项：id 是配置选择键；每会话 create 一块新板（folder 板带扫描游标）。 */
export interface TransferMedium {
  id: string;
  label: string;
  create(options?: { dir?: string }): ScpClipboard | Promise<ScpClipboard>;
}

export function defaultFolderDir(): string {
  return path.join(dataRoots().data, 'clipboard-transfer');
}

// ---- 插件介质扩展点（⑧）装载：插件入口模块 → TransferMedium ----

interface PluginMediumModule {
  default?: { create(options?: { dir?: string }): unknown };
}

export interface PluginMediumSource {
  key: string;
  label: string;
  /** 插件入口模块绝对路径（loader 已做目录越界校验）。 */
  entry: string;
  config: Record<string, unknown>;
}

/** 插件介质 → TransferMedium：动态 import（模块缓存破除防热重载拿旧码）+ factory 包装。 */
export function pluginMediumOf(src: PluginMediumSource): TransferMedium {
  return {
    id: src.key,
    label: src.label,
    create: (options) =>
      import(`${pathToFileURL(src.entry).href}?t=${Date.now()}`).then((mod: PluginMediumModule) => {
        const factory = mod.default;
        if (!factory || typeof factory.create !== 'function') {
          throw new Error(`${src.entry} 的 default 导出缺少 create 函数`);
        }
        return factory.create({ ...src.config, dir: options?.dir }) as never;
      }),
  };
}
