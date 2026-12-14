#!/usr/bin/env node
/**
 * 把桌面采集 sidecar 的本地构建产物放进包内落点
 * `packages/weave-server/bin/screen-capture/<platform>-<arch>/`（发布形态）。
 * 跨平台发布由 CI 在各平台跑同一条命令后收产物。
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = process.platform === 'win32' ? 'weave-screen.exe' : 'weave-screen';
const src = path.join(root, 'packages', 'screen-capture', 'target', 'release', exe);
const dest = path.join(
  root,
  'packages',
  'weave-server',
  'bin',
  'screen-capture',
  `${process.platform}-${os.arch()}`,
  exe,
);

mkdirSync(path.dirname(dest), { recursive: true });
copyFileSync(src, dest);
console.log(`→ ${path.relative(root, dest)}`);
