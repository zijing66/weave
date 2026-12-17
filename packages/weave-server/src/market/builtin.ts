import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { watch } from 'chokidar';
import { builtinMarketRoot } from '@weavecode/templates';
import { WEAVE_MARKETPLACE } from '@weavecode/harness';
import { marketDir } from './manifest.js';
import { linkOrCopy, removeInstalled, type InstallLinkMode } from '@weavecode/harness';
import { invalidateScan } from '../install/scan-cache.js';
import type { LibraryRepository } from '../repositories/libraries.js';

/**
 * 内置仓在市场里的 id。它**必须**等于 harness 的注册键缺省市场
 * （`PluginSurface.pluginKey` 的 `name@weave` 里那个 `weave`）——`marketIdOf`
 * 会把 `<dataRoot>/market/weave/<...>` 下的包判成 `name@weave`，两边同名才使得
 * 「内置仓落地前回落自建市场 / 落地后判成 weaver 市场」得到**同一个键**。
 * 故这里直接引 harness 的常量，不另抄一个字符串。
 */
export const BUILTIN_MARKET_ID = WEAVE_MARKETPLACE;

/** 内置仓在数据目录里的落点：`<dataRoot>/market/weave/`。 */
export function builtinMarketDir(dataRoot: string): string {
  return path.join(marketDir(dataRoot), BUILTIN_MARKET_ID);
}

/** 内置工具包扫描根（仓内 `plugins/`）——`ToolkitSource.root` 用。 */
export function builtinPacksDir(dataRoot: string): string {
  return path.join(builtinMarketDir(dataRoot), 'plugins');
}

/** 内置 SPI 规则包装载根（仓内 `rules/`）。 */
export function builtinRulesDir(dataRoot: string): string {
  return path.join(builtinMarketDir(dataRoot), 'rules');
}

export function isBuiltinMarketDir(candidate: string, dataRoot: string): boolean {
  return path.resolve(candidate) === path.resolve(builtinMarketDir(dataRoot));
}

export interface BuiltinMarketResult {
  /** 本次是否重铺（false = 既有落点已指向当前源，未动盘）。 */
  changed: boolean;
  /** 链接或复制；重铺失败时为 undefined。 */
  form?: InstallLinkMode;
  error?: string;
}

/**
 * 把 `@weavecode/templates` 随包发布的内置仓落到 `<dataRoot>/market/weave/`，
 * 并登记为一条 `libraries` 行（`/market` 与资源管理页据此把它当一个仓库渲染）。
 *
 * **落点用链接（失败回退复制）**：这是「公共全局位置优先链接」的直接落实 ——
 * 落点不是数据，而是随包发布的只读内容，链接既不复制一份、也让「改仓即改内置」
 * 在开发态（源 = `src/resources`）真正即时生效。故**不得**往落点写任何东西
 * （清单/扫描缓存都不落这里：扫描缓存写 `<dataRoot>/market/.weave-scans/`，
 * 是市场根的**兄弟**目录）。
 *
 * 幂等：落点已是指向当前源的链接则不动盘；源变更（换包版本 / 开发态换目录）或
 * 落点是旧的复制件时重铺 —— 重铺走 `removeInstalled`（lstat 判定），
 * 绝不会把链接当目录递归删而删穿到包内。
 */
export async function ensureBuiltinMarket(deps: {
  libraries: Pick<LibraryRepository, 'add' | 'dataRoot'>;
}): Promise<BuiltinMarketResult> {
  const dataRoot = deps.libraries.dataRoot;
  const source = builtinMarketRoot();
  const target = builtinMarketDir(dataRoot);

  // 行先登记（INSERT OR IGNORE 幂等）：DB 重建/落点被清后，仓库仍能被列出。
  deps.libraries.add({ path: target, kind: 'both' });

  const want = await realpath(source);
  // 源树指纹只变才作废扫描缓存：每次启动都删缓存会让首屏读账重扫。
  const stamp = `${want}|${await treeStamp(want)}`;
  const stampFile = path.join(path.dirname(target), '.weave-scans', `${path.basename(target)}.stamp`);
  const prevStamp = await readFile(stampFile, 'utf8').catch(() => null);
  const stampChanged = prevStamp !== stamp;
  const saveStamp = async (): Promise<void> => {
    try {
      await mkdir(path.dirname(stampFile), { recursive: true });
      await writeFile(stampFile, stamp, 'utf8');
    } catch {
      // 写不了指纹只是下次再作废重扫
    }
  };

  const stat = await lstat(target).catch(() => null);
  if (stat) {
    if (stat.isSymbolicLink()) {
      const have = await realpath(target).catch(() => null);
      if (have === want) {
        if (stampChanged) {
          await invalidateScan(target);
          await saveStamp();
        }
        return { changed: false, form: 'link' };
      }
    }
    await removeInstalled(target);
  }
  try {
    const form = await linkOrCopy(source, target);
    await invalidateScan(target);
    await saveStamp();
    return { changed: true, form };
  } catch (e) {
    await invalidateScan(target);
    await saveStamp();
    // 不抛：内置仓缺失只应降级（工具包列表少几项），不该拦住 daemon 启动。
    return { changed: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 源树指纹（相对路径 + 大小 + mtime 的哈希；内置仓目录小，启动扫一遍毫秒级）。 */
async function treeStamp(root: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (dir: string, rel: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, childRel);
        continue;
      }
      const st = await lstat(abs).catch(() => null);
      hash.update(`${childRel}|${st?.size ?? 0}|${st?.mtimeMs ?? 0}\n`);
    }
  };
  await walk(root, '');
  return hash.digest('hex');
}

const WATCH_DEBOUNCE_MS = 500;

/**
 * 内置仓运行期热更新：watch 包内源（`builtinMarketRoot()` 已存在的真实目录），
 * 增删改（含嵌套 SKILL.md / json，全树无 depth 限）防抖后串行同步——
 * 链接模式落点即源、无需重拷；copy 模式全量重铺（复用 `ensureBuiltinMarket`）。
 * 两种模式都先作废市场根的扫描缓存（`changed:false` 也作废——内容可能已变），
 * 再回调 `onChange`（父层 emit + 重载插件）。
 *
 * 只 watch 源、不 watch 落点（链接模式两者同树，watch 落点 = watch 源的回声；
 * copy 模式重铺写落点会触发自循环），也不扫用户项目/安装副本。源不存在不挂
 * watcher（chokidar 对不存在的路径会改挂最近存在的祖先并反复整目录重列）。
 * 错误经 `onError` 报告，绝不 unhandledRejection。
 */
export async function startBuiltinMarketWatch(deps: {
  libraries: Pick<LibraryRepository, 'add' | 'dataRoot'>;
  onChange: () => void | Promise<void>;
  onError?: (e: unknown) => void;
}): Promise<{ close: () => Promise<void> }> {
  const source = builtinMarketRoot();
  if (!existsSync(source)) return { close: async () => {} };

  let timer: NodeJS.Timeout | undefined;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;

  const sync = (): void => {
    chain = chain.then(async () => {
      if (closed) return;
      try {
        await ensureBuiltinMarket({ libraries: deps.libraries });
        await deps.onChange();
      } catch (e) {
        deps.onError?.(e);
      }
    });
  };

  const watcher = watch(source, { ignoreInitial: true, ignorePermissionErrors: true });
  watcher.on('all', () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void sync();
    }, WATCH_DEBOUNCE_MS);
  });
  watcher.on('error', (e) => deps.onError?.(e));
  // 等 ready 再返回：初始扫描未完时发生的写入会被当初始事件吞掉（ignoreInitial
  // 只放行 ready 之后的事件），返回后调用方的第一次变更必须可见。
  await new Promise<void>((resolve) => {
    if (closed) resolve();
    else watcher.once('ready', () => resolve());
  });
  if (closed) {
    await watcher.close().catch(() => {});
    return { close: async () => {} };
  }

  return {
    close: async () => {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await watcher.close().catch(() => {});
      await chain.catch(() => {});
    },
  };
}
