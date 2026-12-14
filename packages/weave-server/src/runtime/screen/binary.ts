import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * 桌面采集 sidecar 的二进制解析：发布形态在包内 `bin/screen-capture/<platform>-<arch>/`，
 * 开发形态回落 `packages/screen-capture/target/release/`。都没有 = 能力置灰。
 */

const exe = process.platform === 'win32' ? 'weave-screen.exe' : 'weave-screen';

export function sidecarBinaryPath(): string | null {
  const candidates = [
    fileURLToPath(new URL(`../../../bin/screen-capture/${process.platform}-${process.arch}/${exe}`, import.meta.url)),
    fileURLToPath(new URL(`../../../../screen-capture/target/release/${exe}`, import.meta.url)),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}
