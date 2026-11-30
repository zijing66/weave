import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { getTmpDir } from '../db/paths.js';

/**
 * zip 预览（零新依赖）：手写 zip 解析（local file header + deflate/inflateRaw），
 * 条目解到 `<tmp>/zip-preview/<sha16(path)>/`——同一 zip 只解一次，TTL 过期即
 * 整目录删除（关闭预览即删的语义由 TTL 兜住，不挂会话状态）。目录穿越条目
 * （`../`、绝对路径、盘符）直接拒——zip 是不可信输入，解压不越界。
 */

/** 解压根（tmp 域，可弃语义）。 */
export function zipPreviewRoot(): string {
  return path.join(getTmpDir(), 'zip-preview');
}

/** zip 条目清单（前端列表用）。 */
export interface ZipEntry {
  name: string;
  /** 解压后字节量（目录为 0）。 */
  size: number;
  isDir: boolean;
}

/** 单条目上限：预览只要看内容，单文件超 8MB 不值得解。 */
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
/** 整包解压总量上限（zip炸弹闸）。 */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** TTL：解压目录超过这么久没被访问即删（关闭即删的落地形态）。 */
const TTL_MS = 30 * 60_000;

function safeEntryName(name: string): string | null {
  const norm = name.replace(/\\/g, '/');
  if (path.isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) return null;
  const parts = norm.split('/').filter((p) => p.length > 0);
  if (parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

/** 手写 zip 中心目录解析 + 逐条目 inflateRaw。坏包/超限 throw（调用方 415）。 */
function extractZip(bytes: Buffer, destRoot: string): ZipEntry[] {
  // EOCD 从尾找（ZIP64 不支持——预览场景包不会超 4GB）
  const eocdIdx = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdIdx < 0) throw new Error('not a zip (EOCD missing)');
  const count = bytes.readUInt16LE(eocdIdx + 10);
  let offset = bytes.readUInt32LE(eocdIdx + 16);
  const entries: ZipEntry[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('bad central directory');
    const method = bytes.readUInt16LE(offset + 10);
    const compSize = bytes.readUInt32LE(offset + 20);
    const nameLen = bytes.readUInt16LE(offset + 28);
    const extraLen = bytes.readUInt16LE(offset + 30);
    const commentLen = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;
    const safe = safeEntryName(name);
    if (!safe) continue;
    const isDir = name.endsWith('/') || compSize === 0 && !name.includes('.');
    // local header 校验 + 数据定位
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('bad local header');
    const lNameLen = bytes.readUInt16LE(localOffset + 26);
    const lExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (isDir) {
      entries.push({ name: safe, size: 0, isDir: true });
      continue;
    }
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? comp : inflateRawSync(comp);
    total += raw.length;
    if (total > MAX_TOTAL_BYTES) throw new Error('zip too large (bomb guard)');
    if (raw.length > MAX_ENTRY_BYTES) {
      entries.push({ name: safe, size: raw.length, isDir: false });
      continue;
    }
    const dest = path.join(destRoot, safe.replace(/\//g, path.sep));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, raw);
    entries.push({ name: safe, size: raw.length, isDir: false });
  }
  return entries;
}

/**
 * 解压（幂等）：目录已存在 = 命中缓存（touch 目录 mtime 续 TTL）；否则整目录
 * 解出。回条目清单（目录在先、名称序，同 dir listing 口径）。
 */
export function extractZipForPreview(abs: string): ZipEntry[] {
  const root = zipPreviewRoot();
  const key = createHash('sha256').update(abs).digest('hex').slice(0, 16);
  const dest = path.join(root, key);
  try {
    const st = statSync(dest);
    if (st.isDirectory()) {
      // touch：mtime 续 TTL
      const now = new Date();
      try {
        readdirSync(dest);
        statSync(dest).atime = now;
      } catch {
        /* 目录坏就重解 */
      }
      return listExtracted(dest);
    }
  } catch {
    /* 首次解压 */
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const entries = extractZip(readFileSync(abs), dest);
  sweepStale(root);
  return entries;
}

/** 解压目录的条目清单（盘上现扫——解包结果即真相）。 */
function listExtracted(dest: string): ZipEntry[] {
  const out: ZipEntry[] = [];
  const walk = (rel: string): void => {
    const abs = rel ? path.join(dest, rel.replace(/\//g, path.sep)) : dest;
    let kids: import('node:fs').Dirent[];
    try {
      kids = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const k of kids) {
      const name = rel ? `${rel}/${k.name}` : k.name;
      if (k.isDirectory()) {
        out.push({ name, size: 0, isDir: true });
        if (out.length < 500) walk(name);
      } else {
        let size = 0;
        try {
          size = statSync(path.join(abs, k.name)).size;
        } catch {
          /* 探不到就算 0 */
        }
        out.push({ name, size, isDir: false });
      }
    }
  };
  walk('');
  out.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
  return out.slice(0, 500);
}

/** TTL 清扫：过期的解压目录整删（挂在每次解压后顺带跑，不设定时器）。 */
function sweepStale(root: string): void {
  let kids: string[];
  try {
    kids = readdirSync(root);
  } catch {
    return;
  }
  for (const k of kids) {
    const dir = path.join(root, k);
    try {
      const st = statSync(dir);
      if (Date.now() - st.mtimeMs > TTL_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 抢删竞态跳过 */
    }
  }
}

/** 预览已解 zip 的成员文件（`GET /sessions/:id/file?path=…&zipEntry=…`）： */
export function readZipEntry(destKey: string, entry: string): Buffer {
  const dest = path.join(zipPreviewRoot(), destKey.replace(/[^0-9a-f]/g, ''));
  const safe = safeEntryName(entry);
  if (!safe) throw new Error('bad entry');
  return readFileSync(path.join(dest, safe.replace(/\//g, path.sep)));
}
