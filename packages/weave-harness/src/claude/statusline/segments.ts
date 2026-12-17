/**
 * Segment token runtime embedded into the generated statusline script:
 * resolves each configured block key against the stdin payload and picks its
 * value template.
 */
export function segmentsRuntime(): string {
  return `// Resolve a segment to its format tokens. null means "no data" — the segment is
// dropped from the line rather than rendering an empty shell.
function segmentTokens(key, seg) {
  switch (key) {
    case 'project': {
      // {name} is the directory basename, {path} the full working directory —
      // the latter is what the reference layout shows.
      var name = path.basename(cwd);
      return cwd ? { name: name, path: cwd } : null;
    }
    case 'git': {
      var branch = cachedGit('branch', GIT_BRANCH_TTL, function () {
        try {
          return require('child_process').execFileSync(
            'git', ['rev-parse', '--abbrev-ref', 'HEAD'],
            { cwd: cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }
          ).toString().trim() || null;
        } catch (e) { return null; }
      });
      if (!branch) return null;
      // workspace.repo is optional (parsed from the git remote) — the token
      // stays empty when absent so the default {branch} format is unaffected.
      var repoInfo = input.workspace && input.workspace.repo;
      var sync = cachedGit('sync', GIT_SYNC_TTL, function () { return gitAheadBehind(cwd); });
      return {
        branch: branch,
        repo: repoInfo && repoInfo.owner ? repoInfo.owner + '/' + repoInfo.name : '',
        ahead: sync ? sync.ahead : '',
        behind: sync ? sync.behind : '',
        sync: sync ? sync.sync : ''
      };
    }
    case 'git_user':
      return cachedGit('git_user', GIT_IDENTITY_TTL, function () {
        // Both fields must be set — a partial identity would render 'name <>'
        var gitUser = gitConfigValue(cwd, 'user.name');
        var gitEmail = gitConfigValue(cwd, 'user.email');
        return gitUser && gitEmail ? { user: gitUser, email: gitEmail } : null;
      });
    case 'changes':
      return cachedGit('changes', GIT_CHANGES_TTL, function () {
        var diff = gitNumstat(cwd);
        return diff ? { added: diff.added, deleted: diff.deleted, files: diff.files } : null;
      });
    case 'model': {
      var model = (input.model && input.model.display_name) || '';
      return model ? { model: model } : null;
    }
    case 'thinking': {
      var level = (input.effort && input.effort.level)
        || (input.model && input.model.effort)
        || (input.thinking && input.thinking.enabled && 'thinking');
      return level ? { level: level } : null;
    }
    case 'context': {
      var cw = input.context_window || {};
      var pct = pctOf(cw.used_percentage);
      if (pct == null) return null;
      var size = cw.context_window_size || 0;
      var remaining = pctOf(cw.remaining_percentage);
      return {
        bar: barFor(pct, CONFIG.bar),
        percent: pct,
        used: humanize(contextUsed(cw, size, pct)),
        total: humanize(size),
        remaining: remaining == null ? '' : remaining,
      };
    }
    case 'tokens': {
      var cw2 = input.context_window || {};
      if (seg && seg.metric === 'context') {
        var used = cw2.total_input_tokens != null
          ? cw2.total_input_tokens + (cw2.total_output_tokens || 0)
          : (input.usage && input.usage.input_tokens != null ? input.usage.input_tokens : null);
        if (used == null) return null;
        var p = pctOf(cw2.used_percentage);
        return { total: humanize(used), percent: p == null ? '' : p };
      }
      var session = sessionTokens(input.transcript_path);
      return session == null ? null : { total: humanize(session), percent: '' };
    }
    case 'cost': {
      var cost =
        (input.cost && input.cost.total_cost_usd) ||
        (input.session && input.session.cost_usd) ||
        input.total_cost_usd;
      if (cost == null) return null;
      var costObj = input.cost || {};
      return {
        cost: '$' + Number(cost).toFixed(2),
        duration: humanizeMs(costObj.total_duration_ms),
        api_duration: humanizeMs(costObj.total_api_duration_ms),
        lines_added: costObj.total_lines_added != null ? String(costObj.total_lines_added) : '',
        lines_removed: costObj.total_lines_removed != null ? String(costObj.total_lines_removed) : ''
      };
    }
    case 'rate': {
      // Which window to report: five_hour (default), seven_day or spend.
      var win = (seg && seg.window) || 'five_hour';
      // the payload spells the third window 'spend_limit', not 'spend'
      var rlKey = win === 'spend' ? 'spend_limit' : win;
      var rl = input.rate_limits && input.rate_limits[rlKey];
      var rp = rl && pctOf(rl.used_percentage);
      if (rp == null) return null;
      var limitLabel = win === 'seven_day' ? '7d' : win === 'spend' ? 'spend' : '5h';
      return { percent: rp, limit: limitLabel, resets: rl.resets_at || '' };
    }
    case 'version':
      return input.version ? { version: input.version } : null;
    case 'output_style':
      return input.output_style && input.output_style.name
        ? { style: input.output_style.name }
        : null;
    case 'session': {
      // Named sessions show their name; anonymous ones fall back to the id
      // prefix so the block always has something to render.
      if (input.session_name) return { name: String(input.session_name).slice(0, 40) };
      return input.session_id ? { name: String(input.session_id).slice(0, 8) } : null;
    }
    case 'exceeds200k':
      return input.exceeds_200k_tokens ? { over: '200k' } : null;
    case 'fast_mode':
      return input.fast_mode ? { mode: 'fast' } : null;
    case 'vim':
      return input.vim && input.vim.mode ? { mode: input.vim.mode } : null;
    case 'pr': {
      var prInfo = input.pr;
      return prInfo && prInfo.number != null
        ? {
            number: prInfo.number,
            state: prInfo.review_state || prInfo.kind || '',
            url: prInfo.url || ''
          }
        : null;
    }
    case 'worktree': {
      var wtInfo = input.worktree;
      return wtInfo && (wtInfo.name || wtInfo.branch)
        ? { name: wtInfo.name || '', branch: wtInfo.branch || '' }
        : null;
    }
    case 'agent':
      return input.agent && input.agent.name ? { name: input.agent.name } : null;
    case 'time':
      return { time: new Date().toLocaleTimeString() };
    default:
      return null;
  }
}

// A segment's value template: an explicit format wins, then the legacy
// context.style field, then the built-in default that predates templates.
function formatFor(key, seg) {
  if (seg.format) return seg.format;
  if (key === 'context' && seg.style && CONTEXT_FORMAT[seg.style]) return CONTEXT_FORMAT[seg.style];
  return SEGMENT_FORMAT[key] || '{value}';
}`;
}
