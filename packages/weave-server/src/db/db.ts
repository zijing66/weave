import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { getDbPath, getDbMigrationsBackupDir } from './paths.js';
import { projectKey } from '../repositories/projects.js';

/**
 * Idempotent schema.
 *
 * Persistence boundary: registry tables (`projects`, `libraries`), the
 * append-only event log (`hook_events`), and the D3 hooks system
 * (`hook_rules` 配置 / `hook_dispatches` 运行态 / `sessions` 会话标题).
 * Skill/MCP *state* is NEVER persisted — it is always read live from the
 * filesystem.
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  path          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  token         TEXT NOT NULL,
  source        TEXT NOT NULL DEFAULT 'init',
  registered_at TEXT NOT NULL,
  last_seen_at  TEXT,
  meta          TEXT,
  sort_order    INTEGER,
  archived_at   TEXT,
  hidden        INTEGER,
  superagent    INTEGER NOT NULL DEFAULT 0,
  -- 外发通知通道选择（JSON 数组）：NULL = 不发（默认，需手动接入），[] = 不发外发通道，
  -- [id…] = 只发这些（会话级 NULL 继承本值；级联解析单点 = notify-fanout.ts）
  notify_channel_ids TEXT,
  -- 应用通道（feishu-app/dingtalk-app）的目标群（JSON 对象 channelId→群 id；
  -- 目标群只按项目/会话级指定，通道本身只存认证）
  notify_targets TEXT
);

CREATE TABLE IF NOT EXISTS hook_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source     TEXT NOT NULL,
  event_type TEXT NOT NULL,
  session_id TEXT,
  payload    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  prompt_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_hook_events_project ON hook_events(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_hook_events_session ON hook_events(session_id);
-- 会话列表（listWithCounts）的那几个相关子查询：MAX(id) WHERE session_id=? AND
-- event_type IN (…)。只有 (session_id) 时每个子查询都要扫该会话全部事件（最大的
-- 会话几万条），实测 63 个会话 3.9s；带上 event_type 后每个类型一次定位，2.6ms。
CREATE INDEX IF NOT EXISTS idx_hook_events_session_type ON hook_events(session_id, event_type, id);
-- 全局搜索（GET /search）的聊天记录路：event_type 先收窄到对话类（约占 2%），
-- 再对 payload 做 json_extract + LIKE——没有这把索引就是 20 万行全表扫。
CREATE INDEX IF NOT EXISTS idx_hook_events_type ON hook_events(event_type);

CREATE TABLE IF NOT EXISTS libraries (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  path     TEXT NOT NULL UNIQUE,
  kind     TEXT NOT NULL DEFAULT 'skill',
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hook_rules (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  priority   INTEGER NOT NULL DEFAULT 0,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  source     TEXT NOT NULL,
  filter     TEXT NOT NULL DEFAULT '{}',
  handler    TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  record     INTEGER NOT NULL DEFAULT 1,
  origin     TEXT NOT NULL DEFAULT 'user',
  plugin_id  TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hook_rules_project ON hook_rules(project_id);

CREATE TABLE IF NOT EXISTS plugin_states (
  id         TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL DEFAULT 1,
  config     TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hook_dispatches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id     TEXT NOT NULL REFERENCES hook_rules(id) ON DELETE CASCADE,
  event_id    INTEGER REFERENCES hook_events(id) ON DELETE SET NULL,
  session_id  TEXT,
  prompt      TEXT NOT NULL,
  status      TEXT NOT NULL,
  mode        TEXT NOT NULL DEFAULT 'manual',
  output      TEXT,
  error       TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_hook_dispatches_rule ON hook_dispatches(rule_id, started_at);
CREATE INDEX IF NOT EXISTS idx_hook_dispatches_status ON hook_dispatches(status);

CREATE TABLE IF NOT EXISTS sessions (
  session_id    TEXT PRIMARY KEY,
  project_id    INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  title         TEXT,
  pending_title TEXT,
  last_seen_at  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  -- 外发通知通道选择（JSON 数组）：NULL = 继承项目，[] = 不发外发通道，
  -- [id…] = 只发这些（级联解析单点 = notify-fanout.ts resolveNotifyChannelIds）
  notify_channel_ids TEXT,
  -- 应用通道目标群覆盖（JSON 对象 channelId→群 id）：缺键 = 继承项目
  notify_targets TEXT,
  -- 上次打开该会话时看到的最新对话消息事件 id（跨终端共享的已读位置；NULL = 从未打开）
  last_read_event_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, last_seen_at);
-- 全局标题搜索的排序（searchByTitle 无 project 前缀，吃不上复合索引左前缀）。
CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions(last_seen_at);

-- 跨会话编排（session-orchestration）：会话订阅 + 序列表保留。点对点消息域
-- 已重塑为纯递送管道（本地文件 + 内存态，不落库）——session_messages 表退役。
-- on_events = 触发类型集 JSON（['idle'] 缺省 | 'turnEnd' | 'messageFailed' 的组合）；
-- remaining = 剩余提醒次数（**所有已选类型共用一个计数**），NULL = 持久化（不失效）。
CREATE TABLE IF NOT EXISTS session_watches (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  watcher_session_id TEXT,
  target_session_id  TEXT NOT NULL,
  notify             TEXT,
  on_events          TEXT,
  remaining          INTEGER,
  fired_at           TEXT,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_watches_target ON session_watches(target_session_id, fired_at);

-- 旁路会话（claude = /btw）：宿主侧问的问题与回答**都不落任何文件**（侧问查询开着
-- skipTranscript，面板历史只在宿主内存里），故 weave 自己发出去的问题只能记在这；
-- 回答由采集事件认领（answer_event_id 指回那条 SubagentStop，answer 存原文——
-- 事件会按保留策略清掉，而这条问答是用户的历史）。
-- status: pending（已打出、等回答）| answered（认领到）| timeout（超窗没等到）。
CREATE TABLE IF NOT EXISTS side_questions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT NOT NULL,
  project_id      INTEGER,
  question        TEXT NOT NULL,
  answer          TEXT,
  answer_event_id INTEGER,
  status          TEXT NOT NULL,
  asked_at        TEXT NOT NULL,
  answered_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_side_questions_session ON side_questions(session_id, id);

-- 跨会话编排：一份 = 节点集（session / webhook）+ 有向边集（边带消息正文）。
-- 节点是对象数组：session 节点 id = sessionId，webhook 节点 id = w:<uuid>
-- （入口带 webhookToken，出口带 url/secret）；入口 = 无入边，出口 = 无出边。
-- project_id = 入口 session 节点所属项目（webhook-only 由创建方显式给）。
-- cron 为 5 字段表达式（NULL = 无定时）；enabled = 停用闸（cron/自然回合都不跑）。
-- 线性链 session_sequences 与旧单起点表已由本模型取代（旧形状行不迁移，
-- 由 rebuildOrchestrations 判形状后一次性重建）。
DROP TABLE IF EXISTS session_sequences;
CREATE TABLE IF NOT EXISTS orchestrations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  project_id   INTEGER NOT NULL,
  start_text   TEXT NOT NULL DEFAULT '',
  nodes        TEXT NOT NULL,
  edges        TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  cron         TEXT,
  last_cron_at TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 编排运行日志：一次触发一行，手动 / webhook / cron 同表（统一视图的数据源）。
-- 编排名与 project_id 去规范化——删编排不删日志（保留「当时跑了什么」）。
-- 状态机在引擎内存，行随每次转场落盘；重启即 interrupted。
CREATE TABLE IF NOT EXISTS orchestration_runs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  orchestration_id   INTEGER NOT NULL,
  orchestration_name TEXT NOT NULL,
  project_id         INTEGER NOT NULL,
  trigger            TEXT NOT NULL,
  status             TEXT NOT NULL,
  deliveries         INTEGER NOT NULL DEFAULT 0,
  state              TEXT NOT NULL,
  error              TEXT,
  created_at         TEXT NOT NULL,
  finished_at        TEXT,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_runs_orch ON orchestration_runs(orchestration_id, id);
CREATE INDEX IF NOT EXISTS idx_orch_runs_project ON orchestration_runs(project_id, id);

-- 全局静态配置（key-value 单表，原 <dataDir>/settings.json 文件——配置
-- 统一落库）。配置项以约定 key 落行（如 terminal.preset / locale /
-- hooks.enabled / events.retentionDays），新增配置零表结构迁移；
-- 值为文本，读时经 mergeDefaults 归一化，坏值自愈回落默认。
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Web Push 订阅（每个浏览器安装一份；endpoint 是推送服务的绝对 URL，
-- 天然唯一键）。推送服务回 404/410 = 订阅已被浏览器端撤销 → 发送侧删除。
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL
);

-- 外发提醒通道（企微/飞书/钉钉群机器人、飞书/钉钉应用、邮件；serverchan/
-- pushplus 退役行原值保留）：config 是 JSON，含平台凭据（与编排 webhook 节点的
-- secret 同口径——dashboard 在认证门后，管理面要能回显重验）。enabled = 参与
-- 提醒扇出与可被编排选用。应用通道的目标群在项目/会话的 notify_targets。
CREATE TABLE IF NOT EXISTS notify_channels (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  config     TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 会话图片上传：内容寻址 id = sha256（天然去重），文件落 <dataDir>/uploads/。
-- 上传 ≠ 投递（资源三层里的「装到目标位」）；与会话的关系经 event_images。
-- dir = 项目自定义存储目录（NULL = 全局默认 <dataDir>/uploads/）；存量行
-- 保持 NULL 留在原处，新上传按项目配置落新路径，零迁移。
CREATE TABLE IF NOT EXISTS uploads (
  id         TEXT PRIMARY KEY,
  media_type TEXT NOT NULL,
  name       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  dir        TEXT
);

-- 会话只读分享：id 即链接里的公开标识；密码 scrypt 落库（独立于 dashboard
-- 口令——每条分享自己的密码，吊销不碰 dashboard 会话）。revoked = 吊销闸。
CREATE TABLE IF NOT EXISTS session_shares (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  revoked       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  note          TEXT,
  -- 可见历史下限（创建时选的起始消息时间）；NULL = 不限
  from_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_shares_session ON session_shares(session_id);

-- 分享访客弹幕：访客在 /share/<id> 页发的短消息。session_title 是发时刻的
-- 快照（会话改名/删除后墙上的来源还在）；dashboard 全局墙与访客页各自读。
CREATE TABLE IF NOT EXISTS share_danmaku (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id      TEXT NOT NULL,
  session_title TEXT NOT NULL,
  sender        TEXT NOT NULL,
  text          TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_share_danmaku_share ON share_danmaku(share_id, id);

-- 会话扩展点（L1 绑定域）：绑定 = 「哪个作用域的哪个扩展点 → 什么决策 →
-- 扇出到哪些端点」的常驻接线。session_id NULL = 项目级（对全部会话生效）、
-- 非空 = 会话级（叠加求值：项目级与会话级各自独立、互不抑制）。endpoints 是
-- JSON [{kind:'session'|'webhook', ...}]（扁平列表、并行扇出、无屏障）。
CREATE TABLE IF NOT EXISTS extension_bindings (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL,
  project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id     TEXT,
  point          TEXT NOT NULL,
  when_text      TEXT,
  condition_text TEXT,
  summarize      TEXT,
  endpoints      TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  webhook_token  TEXT,               -- 外部 webhook 扇入（F1 复活）：token 即凭证，null = 未开
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_extension_bindings_project ON extension_bindings(project_id);

-- 执行日志：一拍一行（按端点展开则一拍多行），激进修剪（每绑定 200 条 + 7 天）。
-- 幂等去重靠 partial 唯一索引（只盖 delivered 行）：执行日志含 when-blocked 等
-- 非投递 stage，全行唯一索引会让回放期的同事件 blocked 行插不进去。
CREATE TABLE IF NOT EXISTS extension_executions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  binding_id      INTEGER NOT NULL REFERENCES extension_bindings(id) ON DELETE CASCADE,
  session_id      TEXT,
  event_id        INTEGER,
  trigger         TEXT NOT NULL DEFAULT 'event',
  stage           TEXT NOT NULL,
  endpoint_kind   TEXT,
  endpoint_target TEXT,
  ok              INTEGER,
  error           TEXT,
  source          TEXT,
  detail          TEXT,
  at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_extension_exec_binding ON extension_executions(binding_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_extension_exec_delivered
  ON extension_executions(binding_id, event_id, endpoint_kind, endpoint_target)
  WHERE stage = 'delivered' AND event_id IS NOT NULL;

-- 消息随附的图（对话气泡的缩略图）：挂在**开轮事件**上——消息域不落库，
-- 图的归宿是会话自己的转录事件，这里只存指针。随 hook_events 级联删。
CREATE TABLE IF NOT EXISTS event_images (
  event_id  INTEGER NOT NULL REFERENCES hook_events(id) ON DELETE CASCADE,
  upload_id TEXT NOT NULL,
  PRIMARY KEY (event_id, upload_id)
);

-- RPG 域（RPG-1 最小 DDL，RPG 稿 §5.3.6 + §三）：角色 = 项目（角色仓库）的登记行，
-- 团队/剧本 = 协调者仓库文件的登记行——**这里只存游戏自己的事实，观察态零冗余**
-- （角色状态/模型/事件统计仍从既有表派生）。仓库落盘是文件层（rpg/roles/），本表
-- 只做「项目 id → 角色」的映射与元数据。
CREATE TABLE IF NOT EXISTS rpg_roles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  archetype   TEXT,                      -- 七型模板（能量/思考/创造/连接/审核/执行/适配；NULL = 自定义）
  persona     TEXT,                      -- 提示词人设（角色插件 manifest 素材实例化时的快照）
  hexagon     TEXT,                      -- JSON 六维基线 {力量:5,...}
  gender      TEXT,                      -- male | female（NULL = 旧角色未生成外貌，不随机洗脸）
  appearance_seed  INTEGER,              -- 外貌种子 0..2147483647（创建 UI 预览用）
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rpg_teams (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  goal        TEXT,
  roles       TEXT NOT NULL DEFAULT '[]', -- JSON [{role: <角色仓库名>, module?}]
  playbook    TEXT,                       -- playbook://<name>（渲染后建编排）
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL, -- 协调者项目（NULL = 未建）
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
-- 修炼/成长记录（行动态：动词门面写入；观察态与游戏态的唯一分界）
CREATE TABLE IF NOT EXISTS rpg_growth (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  role   INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,
  verb   TEXT NOT NULL,                  -- cultivate | equip | ...
  target TEXT NOT NULL,                  -- skill / plugin 名
  detail TEXT,
  at     TEXT NOT NULL
);
-- 六维快照（修炼/修正后落，历史可回放成长曲线）
CREATE TABLE IF NOT EXISTS rpg_hexagram (
  role  INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,
  dims  TEXT NOT NULL,                   -- JSON {力量:5, 智慧:2, ...}
  reason TEXT,                           -- 触发来源（哪次修炼/修正）
  at    TEXT NOT NULL,
  PRIMARY KEY (role, at)
);
-- 技巧维度评分（修炼产出，RPG 稿 §5.2）：角色 → 当前技巧分 + 派生依据；一行一角色
CREATE TABLE IF NOT EXISTS rpg_scores (
  role  INTEGER PRIMARY KEY REFERENCES rpg_roles(id) ON DELETE CASCADE,
  score INTEGER NOT NULL,                -- 0..100
  basis TEXT,                            -- 派生依据说明（基线/实战）
  at    TEXT NOT NULL
);
-- 成就解锁事实（RPG-3 派生落定）：一行 = 一枚成就的首次解锁；派生面重扫
-- hook_events 统计，这里只记事实（哪枚、依据什么计数、何时解锁），重扫幂等。
CREATE TABLE IF NOT EXISTS rpg_achievements (
  role       INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,              -- 成就词表键（封闭枚举，见 rpg/progress.ts）
  stats      TEXT,                       -- 解锁依据摘要（触发口径的计数快照）
  at         TEXT NOT NULL,
  PRIMARY KEY (role, key)
);
-- XP 快照（RPG-3 派生落定）：一行 = 一次派生重算的总量快照（含分项）；读面
-- 直接由 hook_events + growth 现算，本表只留历史曲线。
CREATE TABLE IF NOT EXISTS rpg_xp (
  role      INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,
  total     INTEGER NOT NULL,
  breakdown TEXT,                        -- JSON {quest, turns, cultivation}
  at        TEXT NOT NULL,
  PRIMARY KEY (role, at)
);

-- 房子域（G2，G线设计 §一）：项目组合 = 1 核心工作空间 + N 辅助项目 + team/角色
-- 入住；**同一张 houses 表**，单项目房 = 退化态（core=自己、无成员行）。分身
-- （协调者）= 每房必有的上帝分身，v1 最小形只存人设文本（名字固定语义、随房建）。
CREATE TABLE IF NOT EXISTS rpg_houses (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT NOT NULL,
  core_project_id     INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  coordinator_persona TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rpg_house_members (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  house_id   INTEGER NOT NULL REFERENCES rpg_houses(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,            -- aux（辅助项目）| role（入住角色）
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  role_id    INTEGER REFERENCES rpg_roles(id) ON DELETE CASCADE,
  added_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpg_house_members_house ON rpg_house_members(house_id, id);

-- 出征账（G2 方案 C）：一次出征 = 角色 × 目标项目 × worktree 分支；anchor_* 是
-- 起手快照锚（并回恒锚这个 ref，不跟用户切分支走）。status 词表封闭：
-- active | merged | conflict | dangling（锚定悬空）| frozen | error。
CREATE TABLE IF NOT EXISTS rpg_expeditions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id       INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,
  project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_key   TEXT,                    -- 占位键/会话 id（登记键，认领后改写）
  branch        TEXT NOT NULL,           -- weave/session-xxx 出征分支
  anchor_branch TEXT NOT NULL,           -- 起手锚定的目标分支
  anchor_sha    TEXT NOT NULL,           -- 起手锚定时的分支头
  status        TEXT NOT NULL DEFAULT 'active',
  title         TEXT,                    -- [weave] 出征·<角色>·<目标简述>
  note          TEXT,                    -- 最近一次动作的原文（冲突/悬空原因）
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpg_expeditions_project ON rpg_expeditions(project_id, id);

-- 修炼产物账（G3 修炼玩法，G线设计 §七）：一株作物 = 一次真实构建/生成回合，
-- 产物落角色仓库（字段 = 相对角色仓根的路径）。质量档 = 修真品阶，**度量列是
-- 评定的唯一信号源**（档位不自封——tests/lint/docs 三布尔 + has_artifact 由
-- 上游真实验收判定，宁可判凡不可虚高）。status 词表封闭：
-- growing | harvested（收菜）| discarded（放回）| promoted（已晋升）。
CREATE TABLE IF NOT EXISTS rpg_crops (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id       INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,
  project_id    INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  kind          TEXT NOT NULL,             -- farming（种田=skill）| fishing（钓鱼=插件）
  name          TEXT NOT NULL,             -- 作物名（= skill/插件名）
  artifact_path TEXT,                      -- 产物在角色仓内的相对路径
  has_artifact  INTEGER NOT NULL DEFAULT 0,
  has_tests     INTEGER NOT NULL DEFAULT 0,
  lint_ok       INTEGER NOT NULL DEFAULT 0,
  docs_ok       INTEGER NOT NULL DEFAULT 0,
  grade         TEXT,                      -- 凡 | 灵 | 仙 | 天（NULL = 未评定）
  status        TEXT NOT NULL DEFAULT 'growing',
  note          TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpg_crops_role ON rpg_crops(role_id, id);

-- 合并梯账（G2 段3）：一次并回的每一层动作一行（机械/rerere/mergiraf/AI 修补/
-- 打回），人机共读同一份底账（G线设计 §三 合并链路卡的数据源）。
CREATE TABLE IF NOT EXISTS rpg_merge_ladder (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  expedition  INTEGER REFERENCES rpg_expeditions(id) ON DELETE SET NULL,
  project_id  INTEGER NOT NULL,
  from_branch TEXT NOT NULL,
  into_branch TEXT NOT NULL,
  layer       TEXT NOT NULL,             -- mechanical | rerere | mergiraf | ai | returned
  outcome     TEXT NOT NULL,             -- ok | replay | resolved | unsolvable | returned | failed
  signature   TEXT,                      -- 冲突形状指纹（文件集），AI 修补成功计数按它
  reason      TEXT,
  at          TEXT NOT NULL
);

-- 联邦 peer 注册表（E3，RPG 稿 §六 + D8 预留）：手动 host:port 是基础、mDNS 自动
-- 发现是增强。per-peer token 不落本表——落 <local>/peer-tokens/（0600，同 localToken
-- 纪律）；last_seen_at 是心跳事实，online/offline 由 peerLiveness 派生不存列。
-- 跨机角色邀请（F2，RPG 稿 §六 493-514 裁决：邀请制 + 全程 HITL）：对端经
-- /federation/call 投递的一条待确认记录——只产生记录、不执行任何动作（不违反
-- inject-only）。接受/拒绝必须用户手动点；status 词表封闭（pending/accepted/
-- declined/expired）。
CREATE TABLE IF NOT EXISTS rpg_invitations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id     TEXT NOT NULL,             -- peers.id（对端机器名展示由 join 派生，不冗余）
  team        TEXT NOT NULL,             -- 邀请加入的团队名
  scene       TEXT,                      -- 目标场景（可空）
  roles       TEXT,                      -- JSON 候选角色（可空）
  message     TEXT,                      -- 邀请附言（可空）
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | declined | expired
  decided_by  TEXT,                      -- manual | auto（auto = 自动模式，默认关）
  provenance  TEXT,                      -- §七可观测：谁邀请、AI 推荐了什么、用户实际选了什么
  created_at  TEXT NOT NULL,
  decided_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_rpg_invitations_peer ON rpg_invitations(peer_id, id);

-- 决策分级路由账（G6，G线设计 §六）：每次「路由裁决」一行——级2 呈上帝
-- （pending → approved/rejected）、级1 AI 放行/拦下、级3 机制熔断拦截。级0 零智能
-- 直行不落账（记账是噪声）。source/detail 沿 ConditionDecision 形状（谁判的、
-- 依据）。保留期 = 会话生命周期：session_id 非空的行随会话 purge 级联清，
-- NULL 行（用户当场批的，如晋升）不清。overturned = 上帝翻案位（推翻已生效的
-- AI 自动裁决——复盘翻案率的扫描信号，行不删只翻位）。
CREATE TABLE IF NOT EXISTS rpg_routing_decisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER REFERENCES projects(id) ON DELETE CASCADE, -- 裁决语境（动作主体归属项目；可空）
  session_id  TEXT,
  action      TEXT NOT NULL,      -- RPG_ROUTED_ACTIONS 词表键（routing.ts 唯一权威）
  level       INTEGER NOT NULL,  -- 1 | 2 | 3（级0 不落账）
  basis       TEXT NOT NULL,     -- 路由判据码（irreversible|boundary|value|reversible|mechanism，| 连接）
  input       TEXT,              -- 输入摘要（JSON 串：动作参数快照）
  result      TEXT NOT NULL,     -- pending | approved | rejected | allowed | blocked | tripped
  source      TEXT,              -- decision-model | fork | god（谁裁的；级3 机制 = NULL）
  detail      TEXT,              -- 判断/呈报依据原文（ConditionDecision.reason/detail 同形）
  overturned  INTEGER NOT NULL DEFAULT 0,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpg_routing_decisions_project ON rpg_routing_decisions(project_id, id);
CREATE INDEX IF NOT EXISTS idx_rpg_routing_decisions_session ON rpg_routing_decisions(session_id, id);

-- goal 域（G6，G线设计 §四）：goal = 角色朝目标怎么活（长期驻留直到达成/预算尽/
-- 撤销），区别于跑完即止的普通编排图。本表是事实源；驱动循环（三岔口/自主推进
-- 边）与预算消耗统计是后续批挂上来的执行层。立项即过终态闸——无明确可终止
-- 条件不立项（§二 修订⑤，闸在 goals.ts 与路由入口双设）。
CREATE TABLE IF NOT EXISTS rpg_goals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  house_id      INTEGER REFERENCES rpg_houses(id) ON DELETE CASCADE,  -- 语境（可空）
  role_id       INTEGER NOT NULL REFERENCES rpg_roles(id) ON DELETE CASCADE,  -- 执行者
  project_id    INTEGER REFERENCES projects(id) ON DELETE CASCADE,  -- 行动落点（可空 = 角色仓）
  title         TEXT NOT NULL,
  terminal      TEXT NOT NULL,               -- 终态条件：可验收的自然语言标准（终态闸非空即明）
  budget_turns  INTEGER,                     -- 回合预算上限（NULL = 不设）
  budget_tokens INTEGER,                     -- token 预算上限（NULL = 不设）
  turns_used    INTEGER NOT NULL DEFAULT 0,  -- 已耗回合数（批4b：收尾事件计数，落库事实）
  stall_streak  INTEGER NOT NULL DEFAULT 0,   -- 连续零进展拍数（重置条件 = 拍内发生过工具事件）
  status        TEXT NOT NULL DEFAULT 'active',  -- 词表见 goals.ts GOAL_STATUSES
  status_note   TEXT,                       -- 状态落定原因（终态如何命中/谁裁的）
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rpg_goals_role ON rpg_goals(role_id, id);
CREATE INDEX IF NOT EXISTS idx_rpg_goals_house ON rpg_goals(house_id, id);

-- 路由策略档（G6 进化闭环，G线设计 §六「决策进化闭环」）：复盘 → 提案 →
-- 级2 裁决 → 落档。append-only 版本链（is_current 唯一标记当前生效），一键回滚
-- = 换标记。参数词表含在 params JSON（routingProfile：熔断拍数/推进冷却等），
-- 级2 八条清单永不入 params——提案永不触碰安全边界（红线一）。
CREATE TABLE IF NOT EXISTS rpg_profile_versions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  params       TEXT NOT NULL,             -- JSON（RoutingProfileParams，部分键合法）
  note         TEXT,
  applied_by   TEXT NOT NULL,             -- god | proposal（呈批提案落地 or 上帝直改）
  from_decision INTEGER,                 -- 提案落地的裁决行（可空 = 手改）
  created_at   TEXT NOT NULL,
  is_current   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rpg_profile_versions_current ON rpg_profile_versions(is_current, id);

-- Agent Runtime 域（B0，docs/plan/agent-runtime-terminal-gateway.md §2/§5）：一个
-- headless Agent 实例一行（instance id 是本域主键——OS pid 会复用、harness 会话 id
-- 归宿主，都不作键）。只存生命周期事实；ptyId / terminalSessionId 等实时句柄归
-- Runtime Host 内存。status / execution_mode 词表与转场见 runtime/protocol.ts。
CREATE TABLE IF NOT EXISTS agent_instances (
  id                TEXT PRIMARY KEY,
  project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  harness           TEXT NOT NULL,
  status            TEXT NOT NULL,
  execution_mode    TEXT NOT NULL DEFAULT 'headless',
  working_directory TEXT NOT NULL,
  command           TEXT NOT NULL,
  os_pid            INTEGER,
  harness_session_id TEXT,
  runtime_host_id   TEXT,
  error_message     TEXT,
  launch_entry_id   TEXT,
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  exited_at         TEXT,
  exit_code         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_instances_project ON agent_instances(project_id, id);
CREATE INDEX IF NOT EXISTS idx_agent_instances_status ON agent_instances(status);

-- 联邦 peer 注册表（E3，RPG 稿 §六 + D8 预留）：手动 host:port 是基础、mDNS 自动
-- 发现是增强。per-peer token 不落本表——落 <local>/peer-tokens/（0600，同 localToken
-- 纪律）；last_seen_at 是心跳事实，online/offline 由 peerLiveness 派生不存列。
CREATE TABLE IF NOT EXISTS peers (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  host         TEXT NOT NULL,
  port         INTEGER NOT NULL,
  fingerprint  TEXT,                     -- 对端证书指纹（TOFU 首见记录）
  source       TEXT NOT NULL DEFAULT 'manual', -- manual | mdns | pairing
  last_seen_at TEXT,
  enabled      INTEGER NOT NULL DEFAULT 1,
  scope_projects TEXT,                   -- 会话共享范围：JSON 项目 id 数组；NULL = 全部项目
  created_at   TEXT NOT NULL
);

-- MCP App widget 的会话级数据读写（SEP-1865 setWidgetState/getWidgetState 的
-- 宿主侧落点）：state 是 widget 自己写的 JSON blob，resource_uri 是缓存键同源。
CREATE TABLE IF NOT EXISTS widget_states (
  session_id    TEXT NOT NULL,
  resource_uri  TEXT NOT NULL,
  state         TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (session_id, resource_uri)
);
`;

/** schema 版本（写进 PRAGMA user_version）：结构有变就递增，迁移前据此备份。 */
export const SCHEMA_VERSION = 1;
/** 迁移备份保留份数（`<data>/backups/`，getDbMigrationsBackupDir，每份按库大小计）。 */
const BACKUP_KEEP = 3;

/**
 * 损坏类错误：SQLite 在解析 schema / 读页时给出的那几条。只有这一类才走
 * 「隔离 + 重建」——权限、锁之类的错误重建只会把用户数据白扔掉。
 */
function isCorruptionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /malformed database schema|database disk image is malformed|file is not a database|SQLITE_CORRUPT/i.test(
    msg,
  );
}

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
 * 损坏的库隔离到旁边、重建空库继续启动。dashboard 起不来等于全部功能消失；
 * 坏文件留在 `.corrupt-<时间戳>` 里（连 -wal/-shm 一起），事后可抢救。
 *
 * 隔离后自动抢救一把：sqlite3 CLI 在 PATH 上（或随包的 res/sqlite3）就跑
 * `.recover` 管道重建——成功则恢复库直接顶上（数据回来多少算多少），失败
 * 保持空库照常启动。CLI 缺席不打扰，console 提示手动命令。
 */
function quarantineAndRebuild(dbPath: string, err: unknown): DatabaseSync {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantine = `${dbPath}.corrupt-${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, quarantine + suffix);
    } catch {
      /* 占着搬不动：下面重建会失败，错误照常上抛 */
    }
  }
  const note = err instanceof Error ? err.message : String(err);
  console.error(`[weave] database is corrupt (${note}); moved to ${quarantine}.`);
  if (tryAutoRecover(quarantine, dbPath)) {
    console.log(`[weave] recovered corrupt database from ${quarantine} via sqlite3 .recover.`);
  } else {
    console.error(
      `[weave] starting with a fresh database. Recover the old data with: ` +
        `sqlite3 "${quarantine}" ".recover" | sqlite3 "${dbPath}"`,
    );
  }
  return openAndMigrate(dbPath);
}

/**
 * 自动抢救：探测 sqlite3 CLI（PATH → 伞包 res/sqlite3/）→ `.recover` 管道重建
 * → 重建结果先过一次 openAndMigrate 体检，坏透了不顶上（rename 回去当没发生）。
 * 全程尽力而为：任何一步失败都回落「空库启动」，绝不因抢救失败挡住 daemon。
 */
function tryAutoRecover(quarantine: string, dbPath: string): boolean {
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const candidates = [
    'sqlite3',
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../../res/sqlite3/sqlite3'),
  ];
  for (const cli of candidates) {
    try {
      // 探测：CLI 不在会同步抛 ENOENT（几百 ms 内定论，不挡启动多少）
      execFileSync(cli, ['--version'], { stdio: 'ignore', timeout: 5_000 });
      const recovered = `${quarantine}.recovered`;
      const dump = execFileSync(cli, [quarantine, '.recover'], {
        maxBuffer: 512 * 1024 * 1024,
        timeout: 120_000,
      });
      const probe = new DatabaseSync(recovered);
      try {
        probe.exec(dump.toString('utf8'));
      } finally {
        probe.close();
      }
      // 体检：恢复库必须能走完 openAndMigrate 才配顶上
      openAndMigrate(recovered).close();
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          if (existsSync(dbPath + suffix)) unlinkSync(dbPath + suffix);
        } catch {
          return false;
        }
      }
      renameSync(recovered, dbPath);
      try {
        if (existsSync(recovered + '-wal')) unlinkSync(recovered + '-wal');
        if (existsSync(recovered + '-shm')) unlinkSync(recovered + '-shm');
      } catch {
        /* 残尾下次启动自动清 */
      }
      return true;
    } catch {
      continue; // 这个候选不可用 / 恢复失败：换下一个
    }
  }
  return false;
}

/**
 * Open (creating + migrating if needed) the weave database. 损坏类错误在隔离
 * 重建后继续启动（见 quarantineAndRebuild），其余错误原样上抛。
 */
export function openDatabase(dbPath: string = getDbPath()): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  try {
    return openAndMigrate(dbPath);
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    return quarantineAndRebuild(dbPath, err);
  }
}

function openAndMigrate(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    // WAL 允许跨连接并发读写，但写写仍互斥：inbox 消费线程持有第二个连接，
    // 默认 busy_timeout=0 会让瞬时争用直接抛 SQLITE_BUSY。必须先于下面那条
    // WAL pragma——后者是改写头部的独占写，daemon 正在启动（跑 SCHEMA/迁移）
    // 时另起的 CLI 撞上它就是无重试的 SQLITE_IOERR（Windows 上报 disk I/O error）。
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    // 注意：这里不做全库 quick_check——见 backupIfMigrating 里的说明（1GB 级
    // 的库每次启动逐页扫要几十秒）。schema 坏掉由 SQLite 解析时自己抛。
    backupIfMigrating(db, dbPath);
    rebuildOrchestrations(db);
    db.exec(SCHEMA);
    // 消息域重塑：session_messages 退役（消息 = 纯递送管道，本地文件 + 内存态）。
    // 存量行均为测试数据，随表删；DROP 幂等。
    db.exec('DROP TABLE IF EXISTS session_messages');
    migrateHookRulesColumns(db);
    migrateHookEventsColumns(db);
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
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return db;
  } catch (err) {
    // 抛错时连接还开着：Windows 上文件被占会让隔离改名失败，必须先关
    try {
      db.close();
    } catch {
      /* 已关或底层坏透：上层按原错误处理 */
    }
    throw err;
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
