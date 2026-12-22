import { chmodSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDbMigrationsBackupDir } from './paths.js';
import { projectKey } from '../repositories/projects.js';
import { SCHEMA, SCHEMA_VERSION } from './schema.js';

/** 迁移备份保留份数（`<data>/backups/`，getDbMigrationsBackupDir，每份按库大小计）。 */
const BACKUP_KEEP = 3;

function userVersionOf(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return typeof row?.user_version === 'number' ? row.user_version : 0;
}

/**
 * 迁移前备份：库的 user_version 落后于当前代码时才做（升级到带版本号的版本、
 * 以及以后每次结构变更）。走 `VACUUM INTO`——WAL 模式下直接复制主库会漏掉还在
 * `-wal` 里的已提交页，VACUUM INTO 在同一连接上取一致性快照。备份失败只记日志：
 * 盘满/没权限不该挡住启动。
 */
function backupIfMigrating(db: DatabaseSync, dbPath: string): void {
  if (dbPath === ':memory:') return;
  const current = userVersionOf(db);
  if (current >= SCHEMA_VERSION) return;
  // 要动结构了才做全库体检：quick_check 是逐页扫描，1GB 级的库要几十秒，放在
  // 每次启动上等于把冷启动拖成分钟级。schema 本身坏掉的情况 SQLite 自己会在
  // 解析时抛（正是用户遇到的那条 malformed database schema），走隔离重建。
  const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
  if (check?.quick_check !== undefined && check.quick_check !== 'ok') {
    throw new Error(`malformed database schema (${check.quick_check})`);
  }
  const objects = db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as
    | { n: number }
    | undefined;
  if (!objects || objects.n === 0) return; // 新库，没有可备份的东西
  const dir = getDbMigrationsBackupDir(path.dirname(dbPath));
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `weave-v${current}-${stamp}.db`);
  try {
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    // VACUUM 不受 umask 外的 mode 参数控制，落成后补 chmod：整库明文副本按敏感件对待
    try {
      chmodSync(dest, 0o600);
    } catch {
      /* Windows chmod 有限：尽力而为 */
    }
    console.log(`[weave] database backup before migration: ${dest}`);
    pruneBackups(dir);
  } catch (err) {
    console.error(
      `[weave] database backup failed (continuing): ${err instanceof Error ? err.message : err}`,
    );
  }
}

function pruneBackups(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter((n) => n.startsWith('weave-v') && n.endsWith('.db'))
      .sort();
    for (const stale of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
      try {
        unlinkSync(path.join(dir, stale));
      } catch {
        /* 删不掉就留着，下次再试 */
      }
    }
  } catch {
    /* 目录读不到：备份已写成功与否由 VACUUM 那步决定 */
  }
}

/**
 * 建表 + 全部列级/形状迁移（幂等）。openAndMigrate 在 pragma 之后调它；
 * 恢复流程体检也走同一份迁移。
 */
export function migrateDatabase(db: DatabaseSync, dbPath: string): void {
  backupIfMigrating(db, dbPath);
  rebuildOrchestrations(db);
  db.exec(SCHEMA);
  // 消息域重塑：session_messages 退役（消息 = 纯递送管道，本地文件 + 内存态）。
  // 存量行均为测试数据，随表删；DROP 幂等。
  db.exec('DROP TABLE IF EXISTS session_messages');
  migrateHookRulesColumns(db);
  migrateHookRuleSources(db);
  migrateHookEventsColumns(db);
  migrateHookEventStats(db);
  migrateProjectsColumns(db);
  migrateSessionsColumns(db);
  migrateProjectPaths(db);
  migrateSessionWatchesColumns(db);
  migrateUploadsColumns(db);
  migrateExtensionBindingsColumns(db);
  migrateSessionSharesColumns(db);
  migrateRpgGoalsColumns(db);
  migrateRpgRolesColumns(db);
  migratePeersColumns(db);
  migrateAgentInstancesColumns(db);
  // PRAGMA user_version 写入即使值相同也是一次写事务，已是最新就不写
  if (userVersionOf(db) !== SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
}

/**
 * 注册键归一：存量 `projects.path` 一律重写成 `projectKey` 形态（幂等）——
 * 旧库里同一目录的两种分隔符写法不归一就查不中。归一后若与已有行撞键，那两行
 * 本来就是重复登记——跳过不动，合并留给人工（撞键即抛会把 daemon 开不起来）。
 */
function migrateProjectPaths(db: DatabaseSync): void {
  const rows = db.prepare('SELECT id, path FROM projects ORDER BY id').all() as Array<{
    id: number;
    path: string;
  }>;
  const taken = new Set(rows.map((r) => r.path));
  const upd = db.prepare('UPDATE projects SET path = ? WHERE id = ?');
  for (const r of rows) {
    const key = projectKey(r.path);
    if (key === r.path || taken.has(key)) continue;
    taken.delete(r.path);
    taken.add(key);
    upd.run(key, r.id);
  }
}

/**
 * 会话订阅的列级兜底：存量库补 on_events（触发类型集，NULL = 老行 → 读侧
 * parseOn 归一为缺省 idle）与 remaining（剩余次数；老行按 1 回填——批 2 的
 * 订阅是 one-shot，不能因为 NULL 被读成「持久化」）。
 */
function migrateSessionWatchesColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(session_watches)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return; // 表尚不存在（SCHEMA 已含新列），无须迁移
  if (!cols.has('on_events')) db.exec('ALTER TABLE session_watches ADD COLUMN on_events TEXT');
  if (!cols.has('remaining')) {
    db.exec('ALTER TABLE session_watches ADD COLUMN remaining INTEGER');
    db.exec('UPDATE session_watches SET remaining = 1');
  }
}

function migrateSessionSharesColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(session_shares)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return;
  if (!cols.has('note')) db.exec('ALTER TABLE session_shares ADD COLUMN note TEXT');
  if (!cols.has('from_at')) db.exec('ALTER TABLE session_shares ADD COLUMN from_at TEXT');
}

/**
 * 联邦 peer 的列级兜底：存量库补 scope_projects（会话共享范围，JSON 项目 id
 * 数组；NULL = 全部项目——存量行不迁移即维持原全量共享语义）。
 */
function migratePeersColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(peers)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return;
  if (!cols.has('scope_projects')) db.exec('ALTER TABLE peers ADD COLUMN scope_projects TEXT');
}

/** launch 条目实例回指列（存量库幂等补列；launch 条目域见 launch/store.ts）。 */
function migrateAgentInstancesColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(agent_instances)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return;
  if (!cols.has('launch_entry_id')) db.exec('ALTER TABLE agent_instances ADD COLUMN launch_entry_id TEXT');
}

/**
 * 与 migrateHookRulesColumns 同款的列级兜底：给既有库补 projects.sort_order
 * （dashboard 拖动排序）与 projects.archived_at（归档标记，NULL = 活跃）。
 * 幂等：列已存在则跳过。
 */
function migrateProjectsColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(projects)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return; // 表尚不存在（SCHEMA 已含新列），无须迁移
  if (!cols.has('sort_order')) {
    db.exec('ALTER TABLE projects ADD COLUMN sort_order INTEGER');
  }
  if (!cols.has('archived_at')) {
    db.exec('ALTER TABLE projects ADD COLUMN archived_at TEXT');
  }
  if (!cols.has('hidden')) {
    db.exec('ALTER TABLE projects ADD COLUMN hidden INTEGER');
  }
  if (!cols.has('superagent')) {
    db.exec('ALTER TABLE projects ADD COLUMN superagent INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.has('notify_channel_ids')) {
    db.exec('ALTER TABLE projects ADD COLUMN notify_channel_ids TEXT');
  }
  if (!cols.has('notify_targets')) {
    db.exec('ALTER TABLE projects ADD COLUMN notify_targets TEXT');
  }
}

/** 会话表列级兜底（同 migrateProjectsColumns 判式）：sessions.notify_channel_ids。 */
function migrateSessionsColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return;
  if (!cols.has('notify_channel_ids')) {
    db.exec('ALTER TABLE sessions ADD COLUMN notify_channel_ids TEXT');
  }
  if (!cols.has('notify_targets')) {
    db.exec('ALTER TABLE sessions ADD COLUMN notify_targets TEXT');
  }
  if (!cols.has('last_read_event_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN last_read_event_id INTEGER');
  }
  if (!cols.has('visual_ref')) {
    db.exec('ALTER TABLE sessions ADD COLUMN visual_ref TEXT');
  }
}

/**
 * 与 migrateProjectsColumns 同款的列级兜底：给既有库补 uploads.dir
 * （项目自定义存储目录，NULL = 全局默认）。幂等：列已存在则跳过。
 */
function migrateUploadsColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(uploads)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return; // 表尚不存在（SCHEMA 已含新列），无须迁移
  if (!cols.has('dir')) {
    db.exec('ALTER TABLE uploads ADD COLUMN dir TEXT');
  }
}

/**
 * 编排表形状重建：多入口/节点对象化的新模型不带旧列（start_session_id /
 * handoff_prompt / webhook_token）。判据 = 表在但缺 `enabled` 列（旧形状唯一
 * 稳定特征）→ 整表删掉，交给随后的 SCHEMA 按新形状重建；新表（有 enabled）
 * 永不动。定义不迁移（用户裁决：不考虑旧编排兼容），运行日志行保留。
 */
function rebuildOrchestrations(db: DatabaseSync): void {
  const cols = db
    .prepare('PRAGMA table_info(orchestrations)')
    .all() as Array<{ name: string }>;
  if (cols.length === 0 || cols.some((c) => c.name === 'enabled')) return;
  db.exec('DROP TABLE orchestrations');
}

/**
 * 扩展绑定列级兜底：`webhook_token`（F1 外部 webhook 扇入复活）对旧库补列。
 * 索引先例同 `migrateHookRulesColumns`：SCHEMA 里建在补前列上会炸旧库，
 * 故 `idx_extension_bindings_webhook_token` 在此、列补齐后创建。
 */
function migrateExtensionBindingsColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(extension_bindings)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return;
  if (!cols.has('webhook_token')) db.exec('ALTER TABLE extension_bindings ADD COLUMN webhook_token TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_extension_bindings_webhook_token ON extension_bindings(webhook_token)');
}

/**
 * 与 migrateExtensionBindingsColumns 同款列级兜底：rpg_goals 批4a 先行落表、
 * 批4b 补「已耗回合数 / 连续零进展拍数」两列——既有 CREATE TABLE IF NOT EXISTS
 * 不会给已建库补列，PRAGMA 探测 + ALTER 补上（幂等）。
 */
function migrateRpgGoalsColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(rpg_goals)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return; // 表尚不存在（SCHEMA 已含新列）
  if (!cols.has('turns_used')) db.exec('ALTER TABLE rpg_goals ADD COLUMN turns_used INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('stall_streak')) db.exec('ALTER TABLE rpg_goals ADD COLUMN stall_streak INTEGER NOT NULL DEFAULT 0');
}

/**
 * 无迁移基建下的列级兜底：`CREATE TABLE IF NOT EXISTS` 不会给既有库补列，
 * hook_rules 的 origin/plugin_id（D3 插件来源标记）对旧库用
 * `PRAGMA table_info` 探测 + `ALTER TABLE ADD COLUMN` 补上。
 * 幂等：列已存在则跳过。
 *
 * 注意必须先于 `idx_hook_rules_plugin` 建索引执行——SCHEMA 里的
 * `CREATE INDEX ... ON hook_rules(plugin_id)` 遇到缺列旧库会直接报
 * `no such column`，故该索引也在此处、列补齐后创建。
 */
/** rpg_roles 补「性别 / 外貌种子」两列（既有库 CREATE TABLE IF NOT EXISTS 不补列；幂等）。 */
function migrateRpgRolesColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(rpg_roles)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return; // 表尚不存在（SCHEMA 已含新列）
  if (!cols.has('gender')) db.exec('ALTER TABLE rpg_roles ADD COLUMN gender TEXT');
  if (!cols.has('appearance_seed')) db.exec('ALTER TABLE rpg_roles ADD COLUMN appearance_seed INTEGER');
}

/**
 * hook_events 补 `prompt_hash`（开轮事件正文剔除宿主生成文本后的 hash，投递回执
 * 复核的索引快路径；算法唯一实现 = hooks/delivery/ack-gate 的 `promptHashOf`）。
 * 存量行由 `HookEventRepository.backfillPromptHash` 在 daemon 启动后分批补算。
 */
function migrateHookEventsColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(hook_events)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return;
  if (!cols.has('prompt_hash')) db.exec('ALTER TABLE hook_events ADD COLUMN prompt_hash TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_hook_events_session_prompt_hash ON hook_events(session_id, prompt_hash)',
  );
}

/** hook_event_stats 首次建表时用存量事件回填（之后由触发器增量维护）。 */
function migrateHookEventStats(db: DatabaseSync): void {
  if (db.prepare('SELECT 1 AS x FROM hook_event_stats LIMIT 1').get()) return;
  db.exec(
    `INSERT INTO hook_event_stats (session_id, n, max_id)
     SELECT session_id, COUNT(*), MAX(id) FROM hook_events
     WHERE session_id IS NOT NULL GROUP BY session_id`,
  );
}

function migrateHookRulesColumns(db: DatabaseSync): void {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(hook_rules)')
      .all()
      .map((row) => String((row as { name: string }).name)),
  );
  if (cols.size === 0) return; // 表尚不存在（SCHEMA 已含新列），无须迁移
  if (!cols.has('origin')) {
    db.exec("ALTER TABLE hook_rules ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'");
  }
  if (!cols.has('plugin_id')) {
    db.exec('ALTER TABLE hook_rules ADD COLUMN plugin_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_hook_rules_plugin ON hook_rules(plugin_id)');
}

/** 存量 `hook_rules.source` 的 legacy `claude-event` 形落成 `hook-event`{harness:'claude'}（幂等）。 */
function migrateHookRuleSources(db: DatabaseSync): void {
  const rows = db.prepare('SELECT id, source FROM hook_rules').all() as Array<{
    id: string;
    source: string;
  }>;
  const upd = db.prepare('UPDATE hook_rules SET source = ? WHERE id = ?');
  for (const row of rows) {
    let parsed: { kind?: string; event?: string };
    try {
      parsed = JSON.parse(row.source) as { kind?: string; event?: string };
    } catch {
      continue;
    }
    if (parsed.kind !== 'claude-event' || typeof parsed.event !== 'string') continue;
    upd.run(
      JSON.stringify({ kind: 'hook-event', harness: 'claude', event: parsed.event }),
      row.id,
    );
  }
}
