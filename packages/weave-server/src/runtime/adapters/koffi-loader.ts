/**
 * koffi 动态加载缝：windows-job 的唯一入口。装载失败（未安装 / 原生件不匹）
 * 抛给调用方如实降级——sandbox 能力探测据此答「Windows 档可用性」。
 * `require` 走 CJS 通道（koffi 是 CJS 包，ESM import 的 interop 在 Host 打包态
 * 下不稳）；node:module createRequire 保证从本包解析。
 */
import { createRequire } from 'node:module';

type KoffiModule = typeof import('koffi');

let cached: KoffiModule | null = null;

export function koffi(): KoffiModule {
  if (cached) return cached;
  const req = createRequire(import.meta.url);
  cached = req('koffi') as KoffiModule;
  return cached;
}
