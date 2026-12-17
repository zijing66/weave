/** Largest slice of transcript read in one render, to stay inside the 5s cap. */
const TRANSCRIPT_CHUNK = 8 * 1024 * 1024;

/** Distinct message ids retained in the transcript cache. */
const TRANSCRIPT_ID_CAP = 5000;

/**
 * Data-source runtime embedded into the generated statusline script: git
 * probes (numstat / ahead-behind / config) and the incremental transcript
 * token scan plus context-window usage derivation.
 */
export function dataSourcesRuntime(): string {
  return `// --- data sources ----------------------------------------------------------

// Added/deleted line counts against HEAD. execFile (not exec) so no shell is
// involved — the old implementation shelled out to a cmd.exe-only 'find /c'
// that always failed on POSIX.
function parseNumstat(out) {
  var added = 0, deleted = 0, files = 0;
  var rows = out.split('\\n');
  for (var i = 0; i < rows.length; i++) {
    if (!rows[i]) continue;
    var p = rows[i].split('\\t');
    if (p.length < 3) continue;
    files++;
    // binary files report '-' instead of a line count
    if (p[0] !== '-') added += parseInt(p[0], 10) || 0;
    if (p[1] !== '-') deleted += parseInt(p[1], 10) || 0;
  }
  return { added: added, deleted: deleted, files: files };
}

function gitNumstat(dir) {
  var cp = require('child_process');
  var attempts = [
    ['--no-optional-locks', 'diff', 'HEAD', '--numstat'],
    ['--no-optional-locks', 'diff', '--numstat'],
  ];
  for (var i = 0; i < attempts.length; i++) {
    try {
      return parseNumstat(cp.execFileSync('git', attempts[i], {
        cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true,
      }).toString());
    } catch (e) { /* unborn HEAD, or not a repo — try the next form */ }
  }
  return null;
}

// Commits the branch is ahead of / behind its upstream. A branch without an
// upstream (or a plain directory) just has no sync hint — not an error, so it
// caches as null and the token renders empty.
function gitAheadBehind(dir) {
  try {
    var out = require('child_process').execFileSync(
      'git', ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'],
      { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }
    ).toString().trim();
    var p = out.split(/\\s+/);
    var ahead = parseInt(p[0], 10) || 0;
    var behind = parseInt(p[1], 10) || 0;
    if (!ahead && !behind) return null;
    // behind first: the down arrow is "to pull", the up arrow is "to push"
    var parts = [];
    if (behind) parts.push(behind + '↓');
    if (ahead) parts.push(ahead + '↑');
    return { ahead: String(ahead), behind: String(behind), sync: '(' + parts.join('/') + ')' };
  } catch (e) { return null; }
}

// One git config value. 'git config <key>' resolves precedence itself (repo
// config overrides the global one), so this always yields the EFFECTIVE value.
function gitConfigValue(dir, key) {
  try {
    return require('child_process').execFileSync('git', ['config', key], {
      cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true,
    }).toString().trim();
  } catch (e) { return ''; }
}

// Cumulative session tokens, read from the transcript Claude Code points us at.
//
// The scan is incremental: a tokens entry keyed by transcript path records how
// many bytes have been consumed and the running total, so steady-state renders
// read only the newly appended tail. The same assistant message is written once
// per content block (measured: 73 usage records for 26 distinct messages in one
// real session), so records are de-duplicated by message id — without that the
// total reads roughly three times too high.
function sessionTokens(transcriptPath) {
  if (!transcriptPath) return null;
  var fs = require('fs');
  var stat;
  try { stat = fs.statSync(transcriptPath); } catch (e) { return null; }
  if (!stat.size) return null;

  var store = cache();
  var entry = store.tokens[transcriptPath];
  if (!entry || typeof entry.offset !== 'number' || typeof entry.total !== 'number' || !Array.isArray(entry.ids)) {
    entry = { offset: 0, total: 0, ids: [] };
  }
  // a shorter file means it was truncated or rewritten (/compact) — start over
  if (stat.size < entry.offset) entry = { offset: 0, total: 0, ids: [] };
  store.tokens[transcriptPath] = entry;
  if (stat.size === entry.offset) return entry.total || null;

  var len = Math.min(stat.size - entry.offset, ${TRANSCRIPT_CHUNK});
  var buf = Buffer.alloc(len);
  var read = 0;
  var fd = -1;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    read = fs.readSync(fd, buf, 0, len, entry.offset);
  } catch (e) {
    return entry.total || null;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch (e) {} }
  }

  var chunk = buf.slice(0, read).toString('utf8');
  var lastNewline = chunk.lastIndexOf('\\n');
  // no complete line yet (or the tail is mid-write) — leave it for the next run
  if (lastNewline < 0) return entry.total || null;
  var consumed = lastNewline + 1;

  var seen = {};
  for (var s = 0; s < entry.ids.length; s++) seen[entry.ids[s]] = true;
  var lines = chunk.slice(0, consumed).split('\\n');
  for (var i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    var rec;
    try { rec = JSON.parse(lines[i]); } catch (e) { continue; }
    var msg = rec && rec.message;
    var usage = msg && msg.usage;
    if (!usage) continue;
    var id = msg.id || (rec && rec.uuid);
    if (!id || seen[id]) continue;
    seen[id] = true;
    entry.ids.push(id);
    entry.total += (usage.input_tokens || 0) + (usage.output_tokens || 0)
      + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  }
  entry.offset += consumed;
  if (entry.ids.length > ${TRANSCRIPT_ID_CAP}) {
    entry.ids = entry.ids.slice(entry.ids.length - ${TRANSCRIPT_ID_CAP});
  }
  CACHE_DIRTY = true;
  return entry.total || null;
}

// Tokens in the context window: prefer the component breakdown, then the
// session's input/output totals, then derive from the percentage.
function contextUsed(cw, total, pct) {
  var cu = cw.current_usage;
  if (cu) {
    var sum = (cu.input_tokens || 0) + (cu.output_tokens || 0)
      + (cu.cache_read_input_tokens || 0) + (cu.cache_creation_input_tokens || 0);
    if (sum > 0) return sum;
  }
  if (cw.total_input_tokens != null) {
    return cw.total_input_tokens + (cw.total_output_tokens || 0);
  }
  return Math.round((pct / 100) * (total || 0));
}`;
}
