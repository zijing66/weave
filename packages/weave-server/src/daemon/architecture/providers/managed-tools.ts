import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import {
  MANAGED_TOOL_ARCHIVES,
  type ManagedExternalTool,
  type ManagedToolArchive,
  type ManagedToolPlatform,
  type ProviderReason,
} from '@weavecode/core';
import { dataRoots } from '../../../db/paths.js';

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 5000;
const PLATFORM_KEY_RE = /^[a-z0-9]+-[a-z0-9]+$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export interface ManagedToolLedgerEntry {
  bin: string;
  version: string;
  platform: string;
  archive: ManagedToolArchive | null;
  binRelativePath: string;
  installDirRelativePath?: string;
  sha256: string;
  license?: string;
  notice?: string;
  verifyOutput?: string;
  installedAt: string;
}

export interface ManagedToolLedger {
  schemaVersion: 1;
  tools: Record<string, Record<string, ManagedToolLedgerEntry>>;
}

export interface InstallManagedToolOptions {
  bin: string;
  managed: ManagedExternalTool;
  archivePath?: string;
  allowDownload?: boolean;
  platform?: string;
  dataDir?: string;
  signal?: AbortSignal;
}

export interface InstallManagedToolResult {
  bin: string;
  version: string;
  platform: string;
  binPath: string;
  binRelativePath: string;
  installDirRelativePath?: string;
  sha256: string;
  verifyOutput?: string;
}

export function managedToolPlatformKey(platform = process.platform, arch = process.arch): string {
  return `${platform}-${arch}`;
}

export function managedToolsRoot(dataDir = dataRoots().data): string {
  return path.join(dataDir, 'architecture', 'tools');
}

function ledgerPathOf(dataDir: string): string {
  return path.join(managedToolsRoot(dataDir), 'ledger.json');
}

function emptyLedger(): ManagedToolLedger {
  return { schemaVersion: 1, tools: {} };
}

export function readManagedToolLedger(dataDir = dataRoots().data): ManagedToolLedger {
  try {
    const parsed = JSON.parse(readFileSync(ledgerPathOf(dataDir), 'utf-8')) as Partial<ManagedToolLedger>;
    if (parsed.schemaVersion !== 1 || !parsed.tools || typeof parsed.tools !== 'object' || Array.isArray(parsed.tools)) {
      return emptyLedger();
    }
    return { schemaVersion: 1, tools: parsed.tools as Record<string, Record<string, ManagedToolLedgerEntry>> };
  } catch {
    return emptyLedger();
  }
}

async function writeLedgerAtomic(ledger: ManagedToolLedger, dataDir: string): Promise<void> {
  const dir = managedToolsRoot(dataDir);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.ledger-${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf-8');
  await rename(tmp, ledgerPathOf(dataDir));
}

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.includes('\\')) return false;
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split('/');
  return parts.length > 0 && parts.every((part) => part.length > 0 && part !== '..' && part !== '.');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function validateManagedDeclaration(bin: string, raw: unknown): ProviderReason[] {
  const reasons: ProviderReason[] = [];
  const bad = (message: string): void => {
    reasons.push({ code: 'requires-invalid', message: `externalBin ${bin} managed: ${message}` });
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    bad('must be an object');
    return reasons;
  }
  const declared = raw as Record<string, unknown>;
  if (typeof declared.version !== 'string' || !VERSION_RE.test(declared.version)) {
    bad('version must be a version token');
  }
  for (const key of ['license', 'notice'] as const) {
    if (declared[key] !== undefined && typeof declared[key] !== 'string') bad(`${key} must be a string`);
  }
  if (declared.archive !== undefined && !MANAGED_TOOL_ARCHIVES.includes(declared.archive as ManagedToolArchive)) {
    bad(`archive must be one of ${MANAGED_TOOL_ARCHIVES.join(', ')}`);
  }
  if (declared.bin !== undefined && !isSafeRelativePath(declared.bin)) bad('bin must be a safe relative path');
  if (declared.verifyArgs !== undefined && !isStringArray(declared.verifyArgs)) bad('verifyArgs must be a string array');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bin)) bad('managed bin must be a simple tool name');
  if (!declared.platforms || typeof declared.platforms !== 'object' || Array.isArray(declared.platforms)) {
    bad('platforms must be an object');
    return reasons;
  }
  const platforms = Object.entries(declared.platforms as Record<string, unknown>);
  if (platforms.length === 0) bad('platforms must declare at least one platform');
  for (const [key, value] of platforms) {
    if (!PLATFORM_KEY_RE.test(key)) {
      bad(`platform key is invalid: ${key}`);
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      bad(`platform ${key} must be an object`);
      continue;
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
      bad(`platform ${key} sha256 must be sha256 hex`);
    }
    if (entry.url !== undefined) {
      if (typeof entry.url !== 'string') bad(`platform ${key} url must be a string`);
      else {
        try {
          const parsed = new URL(entry.url);
          if (parsed.protocol !== 'https:') bad(`platform ${key} url must use https`);
        } catch {
          bad(`platform ${key} url is invalid`);
        }
      }
    }
    if (entry.archive !== undefined && !MANAGED_TOOL_ARCHIVES.includes(entry.archive as ManagedToolArchive)) {
      bad(`platform ${key} archive must be one of ${MANAGED_TOOL_ARCHIVES.join(', ')}`);
    }
    if (entry.bin !== undefined && !isSafeRelativePath(entry.bin)) bad(`platform ${key} bin must be a safe relative path`);
    if (entry.verifyArgs !== undefined && !isStringArray(entry.verifyArgs)) bad(`platform ${key} verifyArgs must be a string array`);
    if (entry.sizeBytes !== undefined && (!Number.isInteger(entry.sizeBytes) || (entry.sizeBytes as number) <= 0)) {
      bad(`platform ${key} sizeBytes must be a positive integer`);
    }
  }
  return reasons;
}

export function resolveManagedToolBin(
  bin: string,
  opts: { version?: string; platform?: string; dataDir?: string } = {},
): string | null {
  const dataDir = opts.dataDir ?? dataRoots().data;
  const platform = opts.platform ?? managedToolPlatformKey();
  const entry = readManagedToolLedger(dataDir).tools[bin]?.[platform];
  if (!entry) return null;
  if (opts.version && entry.version !== opts.version) return null;
  if (!isSafeRelativePath(entry.binRelativePath)) return null;
  const abs = path.resolve(dataDir, entry.binRelativePath);
  const root = managedToolsRoot(dataDir);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return existsSync(abs) ? abs : null;
}

function safeEntryPath(raw: string): string {
  const norm = raw.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!norm || norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || norm.includes('\0')) {
    throw new Error(`unsafe archive entry: ${raw}`);
  }
  const parts = norm.split('/').filter((part) => part.length > 0);
  if (parts.length === 0 || parts.some((part) => part === '..' || part === '.')) {
    throw new Error(`unsafe archive entry: ${raw}`);
  }
  return parts.join('/');
}

async function writeExtracted(destRoot: string, rel: string, data: Buffer): Promise<void> {
  const dest = path.resolve(destRoot, rel.replaceAll('/', path.sep));
  const root = path.resolve(destRoot);
  if (dest !== root && !dest.startsWith(root + path.sep)) throw new Error(`unsafe extraction path: ${rel}`);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, data);
}

async function extractZip(buffer: Buffer, destRoot: string): Promise<void> {
  const eocdIdx = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdIdx < 0) throw new Error('not a zip archive (EOCD missing)');
  const count = buffer.readUInt16LE(eocdIdx + 10);
  if (count > MAX_ARCHIVE_ENTRIES) throw new Error('zip archive has too many entries');
  let offset = buffer.readUInt32LE(eocdIdx + 16);
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('invalid zip central directory');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    if (flags & 1) throw new Error('encrypted zip entries are not supported');
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const uncompSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const externalAttrs = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;
    if ((externalAttrs >>> 16 & 0o170000) === 0o120000) throw new Error(`zip symlink entry rejected: ${name}`);
    const isDir = name.endsWith('/');
    const safe = isDir ? safeEntryPath(name.replace(/\/+$/, '')) : safeEntryPath(name);
    if (isDir) continue;
    if (method !== 0 && method !== 8) throw new Error(`unsupported zip compression method ${method}`);
    if (uncompSize > MAX_EXTRACT_BYTES) throw new Error('zip entry exceeds extraction limit');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('invalid zip local header');
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buffer.length) throw new Error('truncated zip entry');
    const compressed = buffer.subarray(dataStart, dataStart + compSize);
    let raw: Buffer;
    if (method === 0) raw = compressed;
    else {
      try {
        raw = inflateRawSync(compressed, { maxOutputLength: MAX_EXTRACT_BYTES });
      } catch {
        throw new Error('zip entry decompression failed');
      }
    }
    total += raw.length;
    if (total > MAX_EXTRACT_BYTES) throw new Error('zip exceeds extraction limit');
    await writeExtracted(destRoot, safe, raw);
  }
}

function parseTarString(header: Buffer, start: number, len: number): string {
  return header.toString('utf8', start, start + len).replace(/\0.*$/, '');
}

function parseTarSize(header: Buffer, start: number, len: number): number {
  const field = header.subarray(start, start + len);
  if (field[0]! & 0x80) {
    let value = 0;
    for (let i = 1; i < field.length; i += 1) value = value * 256 + field[i]!;
    return value;
  }
  const text = field.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('invalid tar size field');
  return Number.parseInt(text, 8);
}

function parsePaxPath(data: Buffer): string | null {
  const text = data.toString('utf8');
  let pos = 0;
  let found: string | null = null;
  while (pos < text.length) {
    const space = text.indexOf(' ', pos);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(pos, space), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > text.length) break;
    const record = text.slice(space + 1, pos + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0) {
      const key = record.slice(0, eq);
      const value = record.slice(eq + 1);
      if (key === 'path') found = value;
    }
    pos += len;
  }
  return found;
}

async function extractTarGz(buffer: Buffer, destRoot: string): Promise<void> {
  let tar: Buffer;
  try {
    tar = gunzipSync(buffer, { maxOutputLength: MAX_EXTRACT_BYTES });
  } catch {
    throw new Error('invalid tar.gz archive');
  }
  let offset = 0;
  let entries = 0;
  let total = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    entries += 1;
    if (entries > MAX_ARCHIVE_ENTRIES) throw new Error('tar archive has too many entries');
    const prefix = parseTarString(header, 345, 155);
    let name = parseTarString(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const size = parseTarSize(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('truncated tar archive');
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (type === 'K') continue;
    if (type === 'x') {
      paxPath = parsePaxPath(data) ?? paxPath;
      continue;
    }
    if (type === 'g') continue;
    if (longName) {
      name = longName;
      longName = null;
    }
    if (paxPath) {
      name = paxPath;
      paxPath = null;
    }
    if (type === '5') {
      safeEntryPath(name.replace(/\/+$/, ''));
      continue;
    }
    if (type !== '0' && type !== '\0') throw new Error(`unsupported tar entry type: ${type}`);
    const safe = safeEntryPath(name);
    total += data.length;
    if (total > MAX_EXTRACT_BYTES) throw new Error('tar archive exceeds extraction limit');
    await writeExtracted(destRoot, safe, Buffer.from(data));
  }
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const dir = rel ? path.join(root, rel) : root;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) out.push(next);
    }
  };
  await walk('');
  return out;
}

async function findExtractedBinary(stageDir: string, expected: string): Promise<string> {
  const exact = path.join(stageDir, expected);
  const exactStat = await stat(exact).catch(() => null);
  if (exactStat?.isFile()) return exact;
  const base = path.posix.basename(expected);
  const names = new Set<string>([base]);
  if (process.platform === 'win32' && !/\.exe$/i.test(base)) names.add(`${base}.exe`);
  const matches = (await listFiles(stageDir))
    .filter((rel) => names.has(path.posix.basename(rel)))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (matches.length === 0) throw new Error(`managed tool binary not found in archive: ${expected}`);
  return path.join(stageDir, matches[0]!.replaceAll('/', path.sep));
}

function detectArchiveType(declared: ManagedToolArchive | undefined, archivePath: string): ManagedToolArchive {
  if (declared) return declared;
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar')) return 'tar.gz';
  if (lower.endsWith('.gz')) return 'gz';
  return 'none';
}

function resolveDownloadProxy(): string | null {
  const env = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.ALL_PROXY ?? process.env.all_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (env && env.trim()) return env.trim();
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf-8', timeout: 3000, windowsHide: true },
      );
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
      const server = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/)?.[1];
      if (enabled && server) {
        if (server.includes('=')) {
          const map = new Map(
            server
              .split(';')
              .map((item) => item.split('='))
              .filter((item): item is [string, string] => item.length === 2),
          );
          const value = map.get('https') ?? map.get('http');
          if (value) return value.includes('://') ? value : `http://${value}`;
        }
        return server.includes('://') ? server : `http://${server}`;
      }
    } catch {
      /* registry proxy unavailable */
    }
  }
  return null;
}

async function downloadViaCurl(
  url: string,
  proxy: string,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const tempPath = path.join(tmpdir(), `wai-tool-${randomBytes(8).toString('hex')}.download`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'curl',
        [
          '-fsSL',
          '--proto',
          '=https',
          '--proto-redir',
          '=https',
          '--max-time',
          '120',
          '--max-filesize',
          String(MAX_ARCHIVE_BYTES),
          '--proxy',
          proxy,
          '--output',
          tempPath,
          url,
        ],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-512);
      });
      const onAbort = (): void => {
        child.kill();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`managed tool download failed: curl unavailable (${err.message})`));
      });
      child.on('exit', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(new Error(`managed tool download failed: curl exited ${String(code)}${stderr ? ` (${stderr.trim()})` : ''}`));
      });
    });
    const st = await stat(tempPath);
    if (st.size > MAX_ARCHIVE_BYTES) throw new Error('managed tool download exceeds size limit');
    return await readFile(tempPath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

async function loadArchiveBuffer(opts: InstallManagedToolOptions, platform: ManagedToolPlatform): Promise<Buffer> {
  if (opts.archivePath) {
    const st = await stat(opts.archivePath).catch(() => null);
    if (!st?.isFile()) throw new Error(`managed tool archive not found: ${opts.archivePath}`);
    if (st.size > MAX_ARCHIVE_BYTES) throw new Error('managed tool archive exceeds size limit');
    return readFile(opts.archivePath);
  }
  if (!opts.allowDownload) throw new Error('managed tool download requires explicit authorization');
  if (!platform.url) throw new Error('managed tool platform has no source url');
  const parsed = new URL(platform.url);
  if (parsed.protocol !== 'https:') throw new Error('managed tool source url must use https');
  const proxy = resolveDownloadProxy();
  if (proxy) return downloadViaCurl(platform.url, proxy, opts.signal);
  const timeout = AbortSignal.timeout(60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const response = await fetch(platform.url, { redirect: 'follow', signal });
  if (!response.ok) throw new Error(`managed tool download failed: HTTP ${response.status}`);
  const contentLength = Number(response.headers.get('content-length') ?? 0);
  if (contentLength > MAX_ARCHIVE_BYTES) throw new Error('managed tool download exceeds size limit');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error('managed tool download exceeds size limit');
  return buffer;
}

function verifyArgsFor(platform: ManagedToolPlatform, managed: ManagedExternalTool): string[] {
  return platform.verifyArgs ?? managed.verifyArgs ?? [];
}

function probeManagedTool(binPath: string, args: string[]): string | undefined {
  if (args.length === 0) return undefined;
  const result = spawnSync(binPath, args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (result.error) throw new Error(`managed tool verification failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`managed tool verification exited with ${String(result.status)}`);
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return output ? output.slice(0, 512) : undefined;
}

export async function installManagedTool(opts: InstallManagedToolOptions): Promise<InstallManagedToolResult> {
  const dataDir = opts.dataDir ?? dataRoots().data;
  const platformKey = opts.platform ?? managedToolPlatformKey();
  const { bin, managed } = opts;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bin)) throw new Error(`invalid managed tool name: ${bin}`);
  const validation = validateManagedDeclaration(bin, managed);
  if (validation.length > 0) throw new Error(validation.map((reason) => reason.message).join('; '));
  const platform = managed.platforms[platformKey];
  if (!platform) throw new Error(`managed tool ${bin} has no artifact for platform ${platformKey}`);
  const buffer = await loadArchiveBuffer(opts, platform);
  if (platform.sizeBytes !== undefined && buffer.length !== platform.sizeBytes) {
    throw new Error(`managed tool archive size mismatch for ${bin}`);
  }
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  if (sha256.toLowerCase() !== platform.sha256.toLowerCase()) {
    throw new Error(`managed tool checksum mismatch for ${bin}`);
  }
  const archiveType = detectArchiveType(platform.archive ?? managed.archive, opts.archivePath ?? platform.url ?? '');
  const toolsRoot = managedToolsRoot(dataDir);
  const suffix = randomBytes(6).toString('hex');
  const stageDir = path.join(toolsRoot, `.staging-${bin}-${suffix}`);
  const destDir = path.join(toolsRoot, bin, managed.version, platformKey);
  const backupDir = path.join(toolsRoot, `.backup-${bin}-${suffix}`);
  await mkdir(stageDir, { recursive: true });
  let swapped = false;
  let hadDest = false;
  try {
    if (archiveType === 'none') {
      const declaredBin = platform.bin ?? managed.bin ?? bin;
      const name = path.posix.basename(declaredBin);
      if (!name) throw new Error('managed tool binary name is empty');
      await writeFile(path.join(stageDir, name), buffer);
    } else if (archiveType === 'gz') {
      const declaredBin = platform.bin ?? managed.bin ?? bin;
      const name = path.posix.basename(declaredBin);
      if (!name) throw new Error('managed tool binary name is empty');
      let raw: Buffer;
      try {
        raw = gunzipSync(buffer, { maxOutputLength: MAX_EXTRACT_BYTES });
      } catch {
        throw new Error('invalid gzip archive');
      }
      await writeFile(path.join(stageDir, name), raw);
    } else if (archiveType === 'zip') {
      await extractZip(buffer, stageDir);
    } else {
      await extractTarGz(buffer, stageDir);
    }
    const expectedBin = platform.bin ?? managed.bin ?? bin;
    const stageBin = await findExtractedBinary(stageDir, expectedBin);
    if (process.platform !== 'win32') await chmod(stageBin, 0o755);
    const verifyOutput = probeManagedTool(stageBin, verifyArgsFor(platform, managed));
    const relInStage = path.relative(stageDir, stageBin);
    await mkdir(path.dirname(destDir), { recursive: true });
    hadDest = existsSync(destDir);
    if (hadDest) await rename(destDir, backupDir);
    await rename(stageDir, destDir);
    swapped = true;
    const binPath = path.join(destDir, relInStage);
    const binRelativePath = path.relative(dataDir, binPath).split(path.sep).join('/');
    const installDirRelativePath = path.relative(dataDir, destDir).split(path.sep).join('/');
    const ledger = readManagedToolLedger(dataDir);
    const perTool = ledger.tools[bin] ?? {};
    const previousEntry = perTool[platformKey];
    perTool[platformKey] = {
      bin,
      version: managed.version,
      platform: platformKey,
      archive: archiveType === 'none' ? null : archiveType,
      binRelativePath,
      installDirRelativePath,
      sha256,
      ...(managed.license ? { license: managed.license } : {}),
      ...(managed.notice ? { notice: managed.notice } : {}),
      ...(verifyOutput ? { verifyOutput } : {}),
      installedAt: new Date().toISOString(),
    };
    ledger.tools[bin] = perTool;
    await writeLedgerAtomic(ledger, dataDir);
    if (hadDest) await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    if (previousEntry?.installDirRelativePath && previousEntry.installDirRelativePath !== installDirRelativePath) {
      if (isSafeRelativePath(previousEntry.installDirRelativePath)) {
        const oldDir = path.resolve(dataDir, previousEntry.installDirRelativePath);
        if (oldDir.startsWith(toolsRoot + path.sep)) await rm(oldDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return { bin, version: managed.version, platform: platformKey, binPath, binRelativePath, sha256, ...(verifyOutput ? { verifyOutput } : {}) };
  } catch (err) {
    if (swapped) {
      await rm(destDir, { recursive: true, force: true }).catch(() => undefined);
      if (hadDest) await rename(backupDir, destDir).catch(() => undefined);
    } else if (hadDest) {
      await rename(backupDir, destDir).catch(() => undefined);
    }
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function uninstallManagedTool(
  bin: string,
  opts: { platform?: string; dataDir?: string } = {},
): Promise<boolean> {
  const dataDir = opts.dataDir ?? dataRoots().data;
  const platformKey = opts.platform ?? managedToolPlatformKey();
  const ledger = readManagedToolLedger(dataDir);
  const perTool = ledger.tools[bin];
  const entry = perTool?.[platformKey];
  if (!perTool || !entry) return false;
  delete perTool[platformKey];
  if (Object.keys(perTool).length === 0) delete ledger.tools[bin];
  await writeLedgerAtomic(ledger, dataDir);
  const root = managedToolsRoot(dataDir);
  let installDir: string | null = null;
  if (entry.installDirRelativePath && isSafeRelativePath(entry.installDirRelativePath)) {
    installDir = path.resolve(dataDir, entry.installDirRelativePath);
  } else if (isSafeRelativePath(entry.binRelativePath)) {
    installDir = path.dirname(path.dirname(path.resolve(dataDir, entry.binRelativePath)));
  }
  if (installDir && installDir !== root && installDir.startsWith(root + path.sep)) {
    await rm(installDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return true;
}
