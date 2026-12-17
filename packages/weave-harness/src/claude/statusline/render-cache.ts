/** How long a repo's git identity is reused before it is looked up again. */
export const GIT_IDENTITY_TTL_SEC = 3600;

/** Diff counts move constantly, but only when something is edited — and the
 *  line is redrawn on a timer far more often than a worktree changes. */
export const GIT_CHANGES_TTL_SEC = 60;

/** The branch only moves on checkout, so a stale minute is preferable to a probe per render. */
export const GIT_BRANCH_TTL_SEC = 60;

/** Ahead/behind move on every commit, but the same one-probe-a-minute tradeoff applies. */
export const GIT_SYNC_TTL_SEC = 60;

/** A failed git lookup is re-probed this soon, never cached for a full TTL. */
export const GIT_RETRY_TTL_SEC = 5;

/**
 * Render-cache runtime embedded into the generated statusline script: per-
 * session cache file plus shared per-project git file, atomic writes, and the
 * TTL/retry policy for cached git facts.
 */
export function renderCacheRuntime(): string {
  return `// --- render cache -----------------------------------------------------------
// Every render is a fresh process, so the file — not the process — is what
// carries the transcript scan across renders. One file per session under
// CACHE_DIR; the git segments do NOT live here (see GIT_FILE below) because
// they describe the worktree rather than the session. The daemon's sweeper
// drops expired entries and files of sessions that stopped rendering.
//
// Top level on purpose: flush() below writes it after main() returns, so a
// render that throws half-way still keeps what it had already scanned.
var CACHE_FILE = null;
var CACHE = null;
// 只在真有条目落定时才回写：纯命中的渲染零写盘（旧实现同样只在未命中时写）。
var CACHE_DIRTY = false;

// Git 段描述的是工作区，不是会话：同一项目的每个会话都在问同一个问题。所以
// 它另存一份按目录分片的文件（git-<cwd 摘要>.json），各会话共享——一个 TTL 内
// 整个项目只付一次 git 子进程，有多少会话在渲染都一样。条目键因此只是
// branch / git_user / changes 三样，不带目录（目录已经是文件名了）。并发写用同一套
// tmp+rename，后写的整份覆盖先写的（丢一条过期条目只会让下次重探一次）。
var GIT_FILE = null;
var GIT_CACHE = null;
var GIT_DIRTY = false;

// Session key: Claude Code's session id, then the transcript basename, then a
// cwd digest for hosts that send neither.
function cacheKeyOf(input) {
  var path = require('path');
  var raw = (input.session_id != null && String(input.session_id))
    || (typeof input.transcript_path === 'string'
      ? path.basename(input.transcript_path, '.jsonl')
      : '');
  if (raw) return raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'session';
  var crypto = require('crypto');
  var cwd = (input.workspace && input.workspace.current_dir) || process.cwd();
  return crypto.createHash('sha1').update(cwd).digest('hex').slice(0, 16);
}

// 分片文件的键恒为项目根：会话可以 cd 进子目录，而 dashboard 底条按项目路径找
// 同一个文件——两边必须哈希同一个字符串（否则底条永远读不到）。项目根优先取
// 脚本自身位置（本文件固定在 <项目>/.claude/helpers/ 下 = weave init 的那个目录），
// 其次宿主的 workspace.project_dir，最后才回落到当前目录。
// 注意：探测仍用会话真实的工作目录（cwd）——状态栏要显示用户此刻所在的位置与
// 那里的改动，只有文件落在哪不跟着漂。
function projectRootOf(input) {
  var path = require('path');
  // 只在脚本确实躺在 <项目>/.claude/helpers/<name> 下时才用位置推导——
  // 别处跑的副本（测试、手工调用）位置没有意义，走宿主给的项目根。
  try {
    var helpers = path.dirname(__filename);
    if (path.basename(helpers) === 'helpers' && path.basename(path.dirname(helpers)) === '.claude') {
      return path.dirname(path.dirname(helpers));
    }
  } catch (e) {}
  var dir = input.workspace && input.workspace.project_dir;
  if (typeof dir === 'string' && dir) return dir;
  return (input.workspace && input.workspace.current_dir) || process.cwd();
}

function initCache(input) {
  var path = require('path');
  var crypto = require('crypto');
  CACHE_FILE = path.join(CACHE_DIR, cacheKeyOf(input) + '.json');
  var root = projectRootOf(input);
  // 一个目录一个文件：大小写不敏感（Windows），分隔符与尾斜杠的不同写法也算同一个
  var dirKey = crypto.createHash('sha1')
    .update(String(root).toLowerCase().replace(/\\\\/g, '/').replace(/\\/+$/, ''))
    .digest('hex').slice(0, 16);
  GIT_FILE = path.join(CACHE_DIR, 'git-' + dirKey + '.json');
}

// Lazily read once per render: a render that touches no cached segment must not
// create a file at all.
function cache() {
  if (CACHE) return CACHE;
  var fs = require('fs');
  var loaded = null;
  try { loaded = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (e) {}
  CACHE = loaded && typeof loaded === 'object' ? loaded : {};
  CACHE.v = 1;
  if (!CACHE.tokens || typeof CACHE.tokens !== 'object') CACHE.tokens = {};
  return CACHE;
}

// 形状与 sweeper 的判据一致（git 条目 + tokens），共享文件因此不必另立回收规则：
// 条目全部过期时它按「两栏都空」把文件删掉。
function gitCache() {
  if (GIT_CACHE) return GIT_CACHE;
  var fs = require('fs');
  var loaded = null;
  try { loaded = JSON.parse(fs.readFileSync(GIT_FILE, 'utf8')); } catch (e) {}
  GIT_CACHE = loaded && typeof loaded === 'object' ? loaded : {};
  GIT_CACHE.v = 1;
  if (!GIT_CACHE.git || typeof GIT_CACHE.git !== 'object') GIT_CACHE.git = {};
  return GIT_CACHE;
}

function writeCacheFile(file, data) {
  var fs = require('fs');
  var path = require('path');
  data.updatedAt = Date.now();
  var tmp = file + '.' + process.pid + '.tmp';
  var payload = JSON.stringify(data);
  // atomic replace: renders overlap while Claude Code re-runs on a debounce
  function put() { fs.writeFileSync(tmp, payload); fs.renameSync(tmp, file); }
  try {
    put();
  } catch (e) {
    // steady state the directory is already there — pay mkdir only when it is not
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); put(); } catch (e2) {}
  }
}

function flushCache() {
  if (!CACHE || !CACHE_FILE || !CACHE_DIRTY) return;
  writeCacheFile(CACHE_FILE, CACHE);
}

function flushGitCache() {
  if (!GIT_CACHE || !GIT_FILE || !GIT_DIRTY) return;
  writeCacheFile(GIT_FILE, GIT_CACHE);
}

// Git-derived segments cost a subprocess each, and Claude Code re-invokes us far
// more often than the value changes. A failed lookup — not a repo, git missing
// from PATH — is cached too, so a directory that never has git stops being
// re-probed on every render; but only for the short retry window, since holding
// a failure for an identity's full TTL would hide the segment for an hour.
function cachedGit(key, ttlSec, produce) {
  var now = Date.now();
  var store = gitCache();
  var hit = store.git[key];
  if (hit && hit.expires > now) return hit.value;
  var value = produce();
  var ttl = value == null ? Math.min(ttlSec, GIT_RETRY_TTL) : ttlSec;
  store.git[key] = { expires: now + ttl * 1000, value: value };
  GIT_DIRTY = true;
  return value;
}`;
}
