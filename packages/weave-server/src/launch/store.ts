import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * launch 条目档案（`.weave/launch.json`，本机档案不入 git——2026-12-10 计划裁决）。
 * 读改写 = 读档→合并→写回；写 = temp+rename 原子替换（auth.json/peer-tokens 同款）。
 * init 只物化空档不覆盖；server 是 writer，用户手编与 API 写 last-writer-wins
 * （同信任域），一致性以 agent_instances.launch_entry_id 为准。
 */

export interface LaunchEntry {
  id: string;
  name: string;
  /** shell 字符串（用户/会话的意图表达，按平台 shell 语义执行）。 */
  command: string;
  /** 相对项目根；server 按 project.path containment 校验。 */
  cwd: string;
  /** 合并顺序固定：条目 env 在前，server 注入的 WEAVE_* 恒覆盖。 */
  env: Record<string, string>;
  /** web = Runtime Host PTY；external = 外部终端（TerminalBackend 拉起）。 */
  target: 'web' | 'external';
  /** 仅 target=web 生效；external 条目在表单置灰。 */
  autostart: boolean;
  sandbox: 'none' | 'light' | 'strict';
  /** strict 档的硬限数值（缺省回落 1GB / 25% 全机）；light/none 忽略。 */
  sandboxLimits?: { memoryBytes?: number; cpuRate?: number };
  /** 实时预览地址（http/https）；缺省 = 该条目不可预览。 */
  previewUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LaunchFile {
  version: 1;
  entries: LaunchEntry[];
}

const LAUNCH_FILE = 'launch.json';

function launchPath(projectPath: string): string {
  return path.join(projectPath, '.weave', LAUNCH_FILE);
}

/** 坏档/缺档 = 空账（用户手编中途的半份文件不该挡住读面）。 */
export async function readLaunchFile(projectPath: string): Promise<LaunchFile> {
  try {
    const raw = await readFile(launchPath(projectPath), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LaunchFile>;
    if (!Array.isArray(parsed.entries)) return { version: 1, entries: [] };
    return { version: 1, entries: parsed.entries.map(normalizeEntry).filter((e): e is LaunchEntry => e !== null) };
  } catch {
    return { version: 1, entries: [] };
  }
}

export async function writeLaunchFile(projectPath: string, file: LaunchFile): Promise<void> {
  const file_path = launchPath(projectPath);
  await mkdir(path.dirname(file_path), { recursive: true });
  const tmp = `${file_path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  await rename(tmp, file_path);
}

/** 逐字段清洗；缺 id/name/command 的行丢弃（半份文件不挡读面）。 */
function normalizeEntry(raw: unknown): LaunchEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<LaunchEntry>;
  if (typeof p.id !== 'string' || p.id === '') return null;
  if (typeof p.name !== 'string' || p.name === '') return null;
  if (typeof p.command !== 'string' || p.command === '') return null;
  const now = new Date().toISOString();
  const env: Record<string, string> = {};
  if (p.env && typeof p.env === 'object') {
    for (const [k, v] of Object.entries(p.env)) {
      if (typeof k === 'string' && k !== '' && typeof v === 'string') env[k] = v;
    }
  }
  return {
    id: p.id,
    name: p.name,
    command: p.command,
    cwd: typeof p.cwd === 'string' && p.cwd !== '' ? p.cwd : '.',
    env,
    target: p.target === 'external' ? 'external' : 'web',
    autostart: p.autostart === true,
    sandbox: p.sandbox === 'light' || p.sandbox === 'strict' ? p.sandbox : 'none',
    sandboxLimits: normalizeLimits(p.sandboxLimits),
    previewUrl: normalizePreviewUrl(p.previewUrl),
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : now,
    updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : now,
  };
}

/** strict 硬限清洗：正数才收（0/负/非数 = 字段缺席）；cpuRate 收敛 [100,10000]（1%~100% 全机）。 */
function normalizeLimits(raw: unknown): { memoryBytes?: number; cpuRate?: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const p = raw as { memoryBytes?: unknown; cpuRate?: unknown };
  const out: { memoryBytes?: number; cpuRate?: number } = {};
  if (typeof p.memoryBytes === 'number' && Number.isFinite(p.memoryBytes) && p.memoryBytes > 0) {
    out.memoryBytes = Math.floor(p.memoryBytes);
  }
  if (typeof p.cpuRate === 'number' && Number.isFinite(p.cpuRate) && p.cpuRate > 0) {
    out.cpuRate = Math.min(10_000, Math.max(100, Math.floor(p.cpuRate)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 预览地址清洗：只收 http/https 绝对地址（坏值 = 字段缺席）。 */
function normalizePreviewUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function newEntryId(): string {
  return `le-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
