import { gzipSync, gunzipSync } from 'node:zlib';

/** 默认随包的表（配置面：项目配置 + 已装清单 + RPG 运行态）。 */
export const BACKUP_TABLES = [
  'projects',
  'settings',
  'hook_rules',
  'plugin_states',
  'libraries',
  'orchestrations',
  'extension_bindings',
  'notify_channels',
  'session_watches',
  'peers',
  'rpg_roles',
  'rpg_teams',
  'rpg_growth',
  'rpg_hexagram',
  'rpg_scores',
  'rpg_achievements',
  'rpg_xp',
  'rpg_houses',
  'rpg_house_members',
  'rpg_expeditions',
  'rpg_crops',
  'rpg_merge_ladder',
  'rpg_invitations',
  'rpg_routing_decisions',
  'rpg_goals',
  'rpg_profile_versions',
] as const;

/** 历史会话域（includeHistory 才随包；uploads 目录与 event_images 同进同退）。 */
export const HISTORY_TABLES = [
  'hook_events',
  'sessions',
  'side_questions',
  'event_images',
  'session_project_context',
  'session_project_operation',
  'session_project_pending',
  'session_project_tombstone',
] as const;

export interface BackupProgress {
  /** 当前阶段。 */
  phase: 'tables' | 'market' | 'uploads' | 'finalize';
  /** 0-1 总进度（按字节估）。 */
  ratio: number;
  /** 预计剩余秒数（前几拍样本不足为 null）。 */
  etaSeconds: number | null;
}

export interface BackupResult {
  file: string;
  bytes: number;
  durationMs: number;
  tables: number;
  marketRepos: number;
  marketSkipped: number;
}

/** 备份运行态（GET /backup/status 与全屏 loading 的数据源）。 */
export interface BackupStatus {
  running: boolean;
  startedAt: string | null;
  progress: BackupProgress | null;
  lastResult: BackupResult | null;
  lastError: string | null;
}

// --- tar（ustar）最小写侧 ---------------------------------------------------

export interface TarEntry {
  name: string;
  data: Buffer;
  mtime: Date;
}

const TAR_BLOCK = 512;

function octal(value: number, len: number): string {
  return value.toString(8).padStart(len - 1, '0') + '\0';
}

/** ustar 头：超长路径按 name/prefix 拆（≤100/155）；拆不开截尾（包面不会出现）。 */
function tarHeader(entry: TarEntry): Buffer {
  const head = Buffer.alloc(TAR_BLOCK);
  let name = entry.name;
  let prefix = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const cut = name.length - 100;
    const slash = name.indexOf('/', Math.max(0, cut - 1));
    if (slash > 0 && slash <= 155) {
      prefix = name.slice(0, slash);
      name = name.slice(slash + 1);
    } else {
      name = name.slice(-100);
    }
  }
  head.write(name, 0, 100, 'utf8');
  head.write(octal(0o644, 8), 100);
  head.write(octal(0, 8), 108);
  head.write(octal(0, 8), 116);
  head.write(octal(entry.data.length, 12), 124);
  head.write(octal(Math.floor(entry.mtime.getTime() / 1000), 12), 136);
  head.write('0', 156);
  head.write('ustar\0', 257);
  head.write('00', 263);
  head.write(prefix, 345, 155, 'utf8');
  let checksum = 0;
  for (const byte of head) checksum += byte;
  head.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return head;
}

/** 打包全部条目为 gzip（一次缓冲；收集完才调用，峰值 = 包明文量）。 */
export function tarGzip(entries: TarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(tarHeader(entry), entry.data);
    const pad = TAR_BLOCK - (entry.data.length % TAR_BLOCK);
    if (pad < TAR_BLOCK) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2));
  return gzipSync(Buffer.concat(chunks), { level: 6 });
}

export interface BackupManifest {
  kind: string;
  version: string;
  schemaVersion: number;
  createdAt: string;
  includeHistory: boolean;
  tables: Record<string, number>;
  market: { repos: number; skipped: number };
}

/**
 * 备份包文件名时刻戳：本地时刻 `YYYY-MM-DD-HH-MM-SS`（全连字符分段，ISO 风、
 * 段位自明——旧无连字符的 HHmmss 尾段要靠位置数）。包名正则（prune/清单/前端
 * 标签）都吃这个形；旧形包在保留期内仍被 prune 的双形正则认到、过期自然滚掉。
 */
export function stampOf(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/** ustar 最小读侧（gunzip + 逐头解析）：还原面只取包内条目，零新依赖。 */
export function untarEntries(buf: Buffer): TarEntry[] {
  const raw = gunzipSync(buf);
  const out: TarEntry[] = [];
  for (let off = 0; off + TAR_BLOCK <= raw.length; ) {
    const name = raw.toString('utf8', off, off + 100).replace(/\0.*$/, '');
    const prefix = raw.toString('utf8', off + 345, off + 500).replace(/\0.*$/, '');
    if (name.length === 0) break;
    const size = parseInt(raw.toString('utf8', off + 124, off + 136).replace(/[\0 ]/g, ''), 8) || 0;
    off += TAR_BLOCK;
    if (size > 0) {
      out.push({ name: prefix ? `${prefix}/${name}` : name, data: raw.subarray(off, off + size), mtime: new Date() });
      const pad = TAR_BLOCK - (size % TAR_BLOCK);
      off += size + (pad < TAR_BLOCK ? pad : 0);
    }
  }
  return out;
}
