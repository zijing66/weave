#!/usr/bin/env node
/**
 * 把 WAI native kernel 的本地构建产物放进平台包落点
 * `packages/weave-provider-tree-sitter-native-<platform>-<arch>/bin/`（发布形态）。
 * 跨平台发布由 CI 在各平台跑同一条命令后收产物。
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = process.platform === 'win32' ? 'weave-wai-native.exe' : 'weave-wai-native';
const src = path.join(root, 'packages', 'wai-tree-sitter-native', 'target', 'release', exe);
const dest = path.join(
  root,
  'packages',
  `weave-provider-tree-sitter-native-${process.platform}-${os.arch()}`,
  'bin',
  exe,
);

mkdirSync(path.dirname(dest), { recursive: true });
copyFileSync(src, dest);
console.log(`→ ${path.relative(root, dest)}`);
