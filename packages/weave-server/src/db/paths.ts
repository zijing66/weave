import path from 'node:path';
import { detectPlatform } from '@weavecode/harness';

/**
 * Absolute path to the global weave data directory (`<configDir>/weave`).
 * `WEAVE_DATA_DIR` 覆盖整个数据根（含库与 data/local/cache 三档）——测试用它把
 * spawn 出的真 CLI 子进程重定向到临时数据目录，别让 init 的 registerProject
 * 写进活库（子进程没法传 dbPath，env 是唯一通道；spawn 默认继承父进程 env）。
 */
export function getDataDir(): string {
  const override = process.env.WEAVE_DATA_DIR;
  if (override && override.trim() !== '') return override;
  return path.join(detectPlatform().configDir, 'weave');
}

/**
 * 数据目录的三档（导出/导入迁移的唯一分档口径，落盘点一律先在这里归档）：
 *
 * - `data/`  实体数据 —— **迁移**整档带走（库、资源市场副本、上传图片、已安装插件内容）
 * - `local/` 本机专属身份 —— **不迁移**（换机器要重设口令、重填 key、重签证书、重开自启）
 * - `cache/` 可弃产物 —— **不迁移**（索引、日志、statusline 缓存、hook 流水、临时安装、daemon 状态）
 */
export interface DataRoots {
  /** 实体数据根；`libraries.path` 的相对基也是它。 */
  data: string;
  /** 本机专属身份根。 */
  local: string;
  /** 可弃缓存与运行期产物根。 */
  cache: string;
}

export function dataRoots(dir: string = getDataDir()): DataRoots {
  return {
    data: path.join(dir, 'data'),
    local: path.join(dir, 'local'),
    cache: path.join(dir, 'cache'),
  };
}

/** 实体数据根 `data/`（市场副本、上传、已装插件、库文件）。 */
export function getDataRoot(dir?: string): string {
  return dataRoots(dir).data;
}

/** Absolute path to the SQLite database file. */
export function getDbPath(dir?: string): string {
  return path.join(dataRoots(dir).data, 'weave.db');
}

/**
 * 数据库迁移前备份目录：库文件所在目录旁的 `backups/`（生产 = `<data>/backups/`，
 * schema 迁移把库降级入口关掉，备份是唯一回退物 → 随数据迁移带走）。与可弃的
 * `getBackupsDir`（`<cache>/backups/` 包备份）分名。dir = 库文件所在目录。
 */
export function getDbMigrationsBackupDir(dbDir: string): string {
  return path.join(dbDir, 'backups');
}

/** 已安装插件内容（SPI 扫描根）；随数据迁移。 */
export function getPluginsDir(dir?: string): string {
  return path.join(dataRoots(dir).data, 'plugins');
}

/** 会话图片上传的落盘根（内容寻址 `<sha256>.<ext>`；绝对路径由 harness 引用）。 */
export function getUploadsDir(dir?: string): string {
  return path.join(dataRoots(dir).data, 'uploads');
}

/** 桌面宠物资产根（`<id>/pet.json + spritesheet.webp`；skill 生成、随数据迁移）。 */
export function getPetsDir(dir?: string): string {
  return path.join(dataRoots(dir).data, 'pets');
}

/** 渲染块 fragment 的稳定落点（模型产物；与上传同级，随数据迁移、可在设置页清理）。 */
export function getVisualizationsDir(dir?: string): string {
  return path.join(dataRoots(dir).data, 'visualizations');
}

/** AI 助手会话 JSONL（`<data>/ai-conversations/<id>.jsonl`；用户数据不入库、随迁移）。 */
export function getAiConversationsDir(dir?: string): string {
  return path.join(dataRoots(dir).data, 'ai-conversations');
}

/**
 * 超级代理项目（上帝 = coordinator 仓）落点：`<data>/superagent/weave/`
 * （2026-11-11 用户裁决：不挂 rpg 域——它是 weave 自带的出厂项目，不是游戏资产）。
 * 游戏（RPG）域的数据也全住这里（同日第二轮裁决）：角色仓与手法库都是它的子目录。
 */
export function getSuperagentRoot(dir?: string): string {
  return path.join(dataRoots(dir).data, 'superagent', 'weave');
}

/**
 * 角色仓库默认根（`<data>/superagent/weave/agents/roles/<role>/`；2026-11-13
 * 用户裁决：游戏资产收进 `agents/` 根级命名空间——仓根让给 teams/playbooks/
 * project/ 这类协调工作面）。自定义根 = settings 键 `rpg.rolesRoot`（RPG 稿
 * §三），缺省走这里。出厂七型模板也物化在同一层（scaffoldCoordinator）——用户
 * 角色名与模板 id 撞名由 provisionRole 的 stat 409 挡住。
 */
export function getRpgRolesRoot(dir?: string): string {
  return path.join(getSuperagentRoot(dir), 'agents', 'roles');
}

/**
 * 全局手法库根（`<data>/superagent/weave/agents/handbook/`，G6 批6）：协调者本体跨
 * house 记忆，memory 目录同构（MEMORY.md 索引 + 单事实单文件）；data 档 ⇒
 * 随迁移整档带走。仓储写入时自建目录。
 */
export function getRpgHandbookRoot(dir?: string): string {
  return path.join(getSuperagentRoot(dir), 'agents', 'handbook');
}

/** Absolute path to the daemon auth file (password hash + secrets, 0600). */
export function getAuthPath(dir?: string): string {
  return path.join(dataRoots(dir).local, 'auth.json');
}

/** Absolute path to the one-shot initial-password marker (0600; 首个 CLI 命令领取后即删). */
export function getInitialPasswordPath(dir?: string): string {
  return path.join(dataRoots(dir).local, 'initial-password');
}

/** Absolute path to the AI assistant key file (`{ apiKey }`, 0600; 密钥不进 settings 表). */
export function getAiKeyPath(dir?: string): string {
  return path.join(dataRoots(dir).local, 'ai.json');
}

/** Absolute path to the decision model key file (`{ apiKey }`, 0600; 同 ai.json 口径). */
export function getDecisionKeyPath(dir?: string): string {
  return path.join(dataRoots(dir).local, 'decision.json');
}

/** Absolute path to the Web Push VAPID keypair file (`{ publicKey, privateKey }`, 0600). */
export function getPushKeysPath(dir?: string): string {
  return path.join(dataRoots(dir).local, 'push.json');
}

/**
 * harness 配置快照根（`<local>/harness-config/<harness>/`）：整份配置文件快照里
 * 可能带 API key，属本机专属 → 落 `local/`、不进 settings 表、不随迁移带走。
 */
export function getHarnessConfigDir(dir?: string): string {
  return path.join(dataRoots(dir).local, 'harness-config');
}

/** 自签证书目录（局域网 HTTPS）。 */
export function getCertsDir(dir?: string): string {
  return path.join(dataRoots(dir).local, 'certs');
}

/** 每会话跨项目元信息物化档根（`<local>/session-context/`，本机专属、不随备份迁移）。 */
export function getSessionContextDir(dir?: string): string {
  return path.join(dataRoots(dir).local, 'session-context');
}

/** per-peer token 落盘目录（`<local>/peer-tokens/`，0600；同 localToken 纪律）。 */
export function getPeerTokensDir(dir?: string): string {
  return path.join(dataRoots(dir).local, 'peer-tokens');
}

/** 开机自启脚本（win32 的 VBS）。 */
export function getAutoStartScriptPath(dir?: string): string {
  return path.join(dataRoots(dir).local, 'weave-autostart.vbs');
}

/** Absolute path to the daemon state file (`{ pid, port, startedAt }`). */
export function getDaemonStatePath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'daemon.json');
}

/** 日志根（接口日志 + 每 harness 的事件采集游标）。 */
export function getLogsDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'logs');
}

/** 文件面活动/会话探测的事实缓存（可弃、可重建；`<cache>/file-facts.json`）。 */
export function getFileFactsCachePath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'file-facts.json');
}

/** 转录派生事实库（可重建缓存；`<cache>/transcript-store.sqlite`）。 */
export function getTranscriptStorePath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'transcript-store.sqlite');
}

/** 更新检测的目录指纹索引（可重建缓存；`<cache>/fingerprint-index.sqlite`）。 */
export function getFingerprintIndexPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'fingerprint-index.sqlite');
}

/** 接口日志根（按小时 JSONL：`api-YYYY-MM-DDTHH.jsonl`，见 daemon/api-log.ts）。 */
export function getApiLogsDir(dir?: string): string {
  return path.join(getLogsDir(dir), 'api');
}

/** 系统关键日志根（按小时 JSONL，24h 滚动清理；见 daemon/system-log.ts）。 */
export function getSystemLogsDir(dir?: string): string {
  return path.join(getLogsDir(dir), 'system');
}

/** hook 文件化管道的落点根（inbox / mirror / outbox 分片、旁路凭据、promptbox）。 */
export function getHooksDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'hooks');
}

/** statusline 渲染缓存（短命 helper 进程写、daemon 定期回收）。 */
export function getStatuslineDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'statusline');
}

/** 安装等一次性操作的临时区。 */
export function getTmpDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'tmp');
}

/**
 * 当前 weave 版本的落盘点（daemon 启动时写、statusline 脚本运行时读）：
 * 生成物里不内联版本号，发版才不会被判成「文件需要更新」。
 */
export function getVersionStampPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'version');
}

/** 项目文件索引快照（`<projectId>.json`，见 daemon/project-files.ts）。 */
export function getIndexDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'index');
}

/**
 * MCP App widget HTML 缓存（`sha256(resourceUri).html`；daemon MCP client 从
 * server 现拉后落盘）：确定性可重取产物（同 uri 重 read 即得），非模型一次性
 * 创作 → cache 档可弃，server 被删后历史气泡走降级占位。
 */
export function getWidgetsCacheDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'widgets');
}

/** runtime Host IPC 的 POSIX socket 目录（`<data>/cache/`，stale socket Host 启动时清）。 */
export function getRuntimeSocketDir(dir?: string): string {
  return dataRoots(dir).cache;
}

/** 终端窗口可见性账面（mux windowId → 上次已知 vis；wezterm 后端对称残局消歧用）。 */
export function getTerminalVisLedgerPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'terminal-vis-ledger.json');
}

/** 进程注入规则快照（daemon 写、session 的 Node preload hook 读）。 */
export function getProcessInjectConfigPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'process-inject.json');
}

/**
 * spawn 差集认窗账面（pane/windowId → OS 窗口 HWND + cwd → 最近落子）：自动隐藏
 * 精确通道的依据，落盘后 daemon 重启不用重认窗。
 */
export function getTerminalHwndLedgerPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'terminal-hwnds.json');
}

/** hook 分发冷却账面（classify 冷却 + 规则去重池；daemon 重启后回环闸不归零）。 */
export function getHookDispatchStatePath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'hook-dispatch-state.json');
}

/** 扩展引擎闸账面（绑定日频次计数 + 连败告警计数；重启后闸不归零）。 */
export function getExtensionStatePath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'extension-state.json');
}

/** 旁白游标账面（sessionId → 转录字节游标；重启后免全量重扫）。 */
export function getNarrationCursorsPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'narration-cursors.json');
}

/** claude init 探针账面（slash_commands 全集；重启后首拍免 9s 重探）。 */
export function getInitProbeLedgerPath(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'claude-init-probe.json');
}

/**
 * 备份包滚动目录（`<cache>/backups/`，7 天滚动保留）：可弃语义——包由库+uploads
 * 现打现取，放 data/ 会被当作实体数据随迁移整档带走（体积翻倍），放 cache/ 丢了
 * 也能重打。
 */
export function getBackupsDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'backups');
}

/** Architecture Provider 安装前缀（data 档，随迁移；npm prefix）。 */
export function getArchitectureProvidersDir(dir?: string): string {
  return path.join(dataRoots(dir).data, 'architecture', 'providers');
}

/** Architecture 全局 cache 根（cache 档；租约与显式 global 缓存）。 */
export function getArchitectureCacheDir(dir?: string): string {
  return path.join(dataRoots(dir).cache, 'architecture');
}

/** 显式 global 缓存落点（`<cache>/architecture/<projectId>/`）。 */
export function getArchitectureProjectCacheDir(projectId: number, dir?: string): string {
  return path.join(getArchitectureCacheDir(dir), String(projectId));
}
