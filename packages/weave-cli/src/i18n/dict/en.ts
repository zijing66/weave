import { HARNESS_DIRS, HARNESS_KEYS } from '@weavecode/core';
import { zh } from './zh.js';

/** CLI English dictionary — mirrors zh.ts key-for-key. */
export const en: Record<keyof typeof zh, string> = {
  // --- help output ---
  'help.tagline': 'weave v{version} — Harness tool',
  'help.usage': 'Usage: weave <command> [options]',
  'help.commands': 'Commands:',
  'help.globalOptions': 'Global options:',
  'help.subcommands': 'Available subcommands:',
  // --- parse / run errors ---
  'cli.unknownCommand': 'Unknown command: {command}',
  'cli.error': 'Error: {error}',
  'cli.missingRequired': 'Missing required option: --{name}',
  'cli.invalidChoice': 'Invalid value for --{name}: "{value}". Choices: {choices}',
  'cli.missingSubcommand': 'Command {command} requires a subcommand',
  'cli.unknownSubcommand': 'Unknown subcommand: {command} {subcommand}',
  'cli.unexpectedPositional': 'Command {command} does not accept argument "{arg}"',
  // --- global options ---
  'flag.help': 'Show help',
  'flag.version': 'Show version',
  'flag.verbose': 'Verbose output',
  'flag.quiet': 'Suppress non-essential output',
  // --- command descriptions ---
  'cmd.init.desc': 'Initialize weave harness in the current project',
  'cmd.uninstall.desc': 'Remove weave init outputs (reset the init commit when it is HEAD, otherwise commit the removal)',
  'cmd.status.desc': 'Show current harness status',
  'cmd.daemon.desc': 'Manage the background daemon (start, stop, status)',
  'cmd.daemon.start.desc': 'Start the daemon in the background (no browser — see `weave dashboard`)',
  'cmd.daemon.stop.desc': 'Stop the running daemon',
  'cmd.daemon.status.desc': 'Show daemon status',
  'cmd.dashboard.desc': 'Open the web console in a browser (starts the daemon if needed)',
  'cmd.chpass.desc': 'Change the dashboard login password (new password given; no old password needed locally)',
  'cmd.scan.desc': 'Scan for weave-initialized projects and register them',
  'cmd.doctor.desc': 'Diagnose local wiring: is this checkout registered with the local weave server',
  'cmd.env.desc': 'Environment self-check (JSON): is this dir a weave-managed project and how to reach the local daemon (agent guard; exit 1 when unmanaged)',
  'cmd.agent.description': 'Agent instance operations (attach to a headless instance terminal)',
  'cmd.agentAttach.description': 'Bridge a session web terminal into this terminal (same instance, no agent restart)',
  'cmd.agentAttach.readonly': 'Attach read-only (do not request input lease)',
  'out.attach.noInstance': 'No live instance to attach{sessionId} (open the session in the web terminal first)',
  'out.attach.attaching': 'Attaching to {instance} ({title})… Ctrl+Q to quit',
  'out.attach.attachedBanner': '── attached ({mode}) ──',
  'out.attach.leaseDenied': 'Input lease held by another client (watching read-only)',
  'out.attach.leaseReleased': 'Input lease released (read-only now, Ctrl+Q to detach)',
  'out.attach.detached': '── detached (instance keeps running) ──',
  'out.attach.handshakeFailed': 'WebSocket handshake failed: {status}',
  // --- command option descriptions ---
  'flag.init.preset': 'Configuration preset: minimal, default, or full',
  'flag.init.force': 'Overwrite existing files',
  'flag.init.noInteractive': 'Disable interactive prompts',
  'flag.init.hooks':
    'Comma-separated hook events to register (preToolUse,postToolUse,userPromptSubmit,sessionStart,stop,stopFailure,subagentStop,subagentStart,notification,postToolUseFailure,permissionRequest,permissionDenied,preCompact,sessionEnd,preModelSwitch); "none" registers none; default: all',
  'flag.init.harness': `Comma-separated harness surfaces to initialize (${HARNESS_KEYS.join(', ')}); omitted → interactive multiselect on a TTY, default ${HARNESS_KEYS[0]}`,
  'flag.dir': 'Target directory (default: current directory)',
  'flag.scan.dir': 'Root directory to scan (default: current directory)',
  'flag.dashboard.noOpen': 'Print the dashboard URL without opening a browser',
  // --- daemon command output ---
  'out.daemon.alreadyRunning': 'Daemon already running on port {port}',
  'out.daemon.started': 'Daemon started on https://{host}:{port}',
  'out.daemon.startUnconfirmed':
    'Daemon not answering on port {port} — it may have crashed at boot (see cache/logs/daemon-boot.log in the data dir)',
  'out.daemon.stopped': 'Daemon stopped (pid {pid}).',
  'out.daemon.statusNotRunning': 'Daemon: not running',
  'out.daemon.statusRunning': 'Daemon: running (pid {pid}, port {port}, up {uptime}s)',
  'out.daemon.urlsTitle': 'Access URLs:',
  'out.daemon.statusStale': 'Daemon: stale state (pid {pid}, port {port} not responding)',
  // --- doctor command output ---
  'out.doctor.header': '\n  Weave Doctor — local wiring\n',
  'out.doctor.dir': 'directory',
  'out.doctor.initialized': 'initialized',
  'out.doctor.yes': 'yes',
  'out.doctor.no': 'no',
  'out.doctor.daemon': 'daemon',
  'out.doctor.daemonRunning': 'running on port {port}',
  'out.doctor.daemonStopped': 'not running',
  'out.doctor.registered': 'registered',
  'out.doctor.registeredYes': 'yes (id {id}, source {source})',
  'out.doctor.registeredNo': 'no — this checkout is not in the local registry',
  'out.doctor.registeredArchived': 'archived (id {id})',
  'out.doctor.token': 'token',
  'out.doctor.tokenOk': 'ok',
  'out.doctor.tokenMissing': 'missing (.weave/token absent)',
  'out.doctor.tokenUnregistered': 'present, but the project is not registered',
  'out.doctor.tokenStale': 'stale — differs from the registry token',
  'out.doctor.warnNotRegistered':
    'This project carries weave files but is not registered with the local weave server.',
  'out.doctor.fixInit':
    'Run `weave init` to (re)register this checkout, refresh harness files, and rewrite local paths.',
  'out.doctor.fixScan': 'Or `weave scan -d <parent>` to discover and register projects in bulk.',
  'out.doctor.warnArchived':
    'This project is registered but archived — restore it from the dashboard to use it again.',
  'out.doctor.warnTokenMissing':
    'Registered, but `.weave/token` is missing — hooks cannot authenticate until it is regenerated.',
  'out.doctor.warnTokenStale':
    'Registered, but `.weave/token` belongs to another checkout — regenerate it.',
  'out.doctor.ok': 'OK — this checkout is registered and its token matches.',
  'out.doctor.fixDaemon':
    'The daemon is not running; start it with `weave daemon start` when you need collection.',
  // --- doctor delivery-diagnostics section (GET /messaging/diagnostics) ---
  'out.doctor.diagHeader': '\n  Weave Doctor — message delivery (project #{id})\n',
  'out.doctor.diagFailed':
    'Delivery diagnostics unavailable ({error}) — the daemon refused, the local token is wrong, or the daemon predates this route.',
  'out.doctor.diagDaemon': 'daemon',
  'out.doctor.diagDaemonValue': 'v{version} · {platform} · terminal preset {preset} {channel}',
  'out.doctor.diagChannelOn': '(text-injection channel present)',
  'out.doctor.diagChannelOff': '(no text-injection channel)',
  'out.doctor.diagScript': 'capture script',
  'out.doctor.diagScriptNone': 'absent — no weave-generated hook script (run `weave init`)',
  'out.doctor.diagScriptNotOwned':
    'the {source}-level script is not weave-generated (weave neither refreshes nor trusts it; `weave init --force` overwrites)',
  'out.doctor.diagScriptValue':
    '{harness} · {source} level · version {version} · reports credentials {inbox} · reports pane {pane}',
  'out.doctor.diagSourceUser': 'user',
  'out.doctor.diagSourceProject': 'project',
  'out.doctor.diagSourceNone': 'none',
  'out.doctor.diagYes': 'yes',
  'out.doctor.diagNo': 'no',
  'out.doctor.diagMissing': '—',
  'out.doctor.diagUnknownAlive': 'undecidable',
  'out.doctor.diagUntitled': 'untitled',
  'out.doctor.diagNoSessions': 'Nothing to diagnose — no session is alive right now.',
  'out.doctor.diagReady': 'ready',
  'out.doctor.diagUnavailable': 'unavailable ({reason})',
  'out.doctor.diagUnknown': 'undecidable ({reason})',
  'out.doctor.diagSession': '{id} "{title}"  alive {alive} · events {events} · last {last}',
  'out.doctor.diagChannels': 'inbox {inbox}   queue {queue}   relay {relay}   terminal {terminal}',
  'out.doctor.diagQueue': 'queue {pending} · stalled {stalled}',
  'out.doctor.diagHints': 'fix: {hints}',
  'out.doctor.reason.noMechanism': 'this harness has no such mechanism',
  'out.doctor.reason.noCredentials': 'no credentials',
  'out.doctor.reason.authTokenRequired': 'this platform needs credentials and the host gave none',
  'out.doctor.reason.noPeerName': 'no peer name in the registry',
  'out.doctor.reason.noBackend': 'this terminal preset has no text-injection backend',
  'out.doctor.reason.noPaneEnv': 'no pane locator was reported',
  'out.doctor.reason.paneEnvConflict':
    'pane locator is held by another session (fork inherited the same terminal)',
  'out.doctor.hint.noHookScript': 'no weave-generated hook script → run `weave init`',
  'out.doctor.hint.hookScriptNotWeave':
    'the hook script is not weave-generated (weave neither refreshes nor trusts it) → move it aside, or `weave init --force`',
  'out.doctor.hint.hookScriptStale':
    'the hook script was generated by an older weave and does not report delivery credentials → re-run `weave init`, then restart the session',
  'out.doctor.hint.noEvents':
    'this session has no hook events at all (started before init? the script never ran?)',
  'out.doctor.hint.noInboxCredentials':
    'the script can report, yet this session never did (the host exports no messaging socket env, or the session predates the script) → restart the session',
  'out.doctor.hint.inboxTokenRequired':
    'inbox delivery needs a token on this platform; the host exports no messaging token env',
  'out.doctor.hint.noPeerName':
    'this session has no peer name — the relay addresses sessions by name and skips nameless ones',
  'out.doctor.hint.terminalNoBackend':
    'this terminal preset cannot inject text → wezterm is what gives layer ② a fallback',
  'out.doctor.hint.terminalNoPaneEnv':
    'no pane locator was reported (this terminal exports no WEZTERM_*) → only the title+cwd fallback is left',
  'out.doctor.hint.terminalPaneEnvConflict':
    "this session's pane locator overlaps another session's (fork inherited the same terminal) → delivery is refused so keys never land in someone else's terminal; close one of the two to recover",
  'out.doctor.hint.notRunning':
    'the session process is gone (messages settle as failed/offline, they never queue)',
  'out.doctor.hint.queued': 'the queue still holds backlog',
  'out.doctor.hint.stalled':
    'the ack gate is set (no receipt in time, or delivery failed) → resend, or wait for the receipt',
  // --- dashboard command output ---
  'out.dash.browserFailed': '(could not launch a browser automatically — open it manually)',
  'out.dash.stopHint': 'Stop it later with `weave daemon stop`.',
  'out.dash.noBundle': 'The web bundle is not built, so the daemon has nothing to serve.',
  'out.dash.buildHint':
    '  Build it with `pnpm build:web`, or run the Vite dev server: `pnpm dev:web` (https://localhost:9527).',
  'out.dash.url': '\n  Dashboard: {url}\n',
  'out.dash.certHint': '  Install this certificate on phones / other hosts (avoids HTTPS warnings): {url}',
  'out.dash.noOpen': '  (--no-open: not launching a browser)',
  'out.dash.initialPassword':
    '\n  Initial login password: {password}\n  (shown only once; change it with `weave chpass <new password>`)\n',
  // --- chpass command runtime output ---
  'out.chpass.ok': 'Dashboard login password updated — signed-in browsers must log in again.',
  'out.chpass.fail': 'Failed to change password: {error}',
  'out.chpass.usage': 'Usage: weave chpass <new password> (at least 6 characters)',
  // --- scan command output ---
  'out.scan.registered': 'Registered {count} project(s) from {root}',
  // --- uninstall command runtime output ---
  'out.uninstall.banner': 'Uninstalling weave: {target}',
  'out.uninstall.notInitialized': 'No .weave/ found — this project is not initialized, nothing to uninstall.',
  'out.uninstall.done': 'Uninstalled: removed {files} file(s), {dirs} directorie(s)',
  'out.uninstall.modified': 'Rewrote {count} file(s) (weave-added keys/sections stripped)',
  'out.uninstall.keptUser': 'Kept {count} generated-location file(s) that differ from weave sources (likely user-edited):',
  'out.uninstall.restored': 'Restored the AGENTS.md displaced by init (from .weave/backup/)',
  'out.uninstall.gitReset': 'The init commit was HEAD — pointer rolled back to {sha}, history clean',
  'out.uninstall.gitCommit': 'Created removal commit {sha} ({count} file(s))',
  'out.uninstall.gitNoChanges': 'No tracked weave files changed — nothing committed',
  'out.uninstall.gitDirty': 'Index not empty — files cleaned, git skipped to avoid touching staged content',
  'out.uninstall.gitNotRepo': 'Not inside a git repository — files cleaned only',
  'out.uninstall.gitFailed': 'git failed: {error} (files are already cleaned)',
  'out.uninstall.serverRemoved':
    'Unregistered project {name} from the weave server (purged {events} events / {dispatches} dispatches / {sessions} sessions)',
  'out.uninstall.serverFailed': 'Failed to unregister from the weave server: {error}',
  // --- uninstall internal warns ---
  'uninstall.pluginScanFailed': 'Plugin template scan failed (that part skipped): {error}',
  // --- status command output ---
  'out.status.notInitialized': 'Weave not initialized. Run `weave init` first.',
  'out.status.header': '\n  Weave Harness Status\n',
  'out.status.col.cliVersion': 'CLI version',
  'out.status.col.initVersion': 'Init version',
  'out.status.col.initialized': 'Initialized',
  'out.status.col.preset': 'Preset',
  'out.status.col.harness': 'Harness',
  'out.status.unknown': 'unknown',
  'out.status.present': 'present',
  'out.status.missing': 'missing',
  'out.status.issuesFound': '  {count} issue(s) found:\n',
  'out.status.issue': '    - {message}',
  'out.status.fix': '      fix: {fix}',
  // --- init flow output and table headers ---
  'init.banner': '\n  Weave — coding-agent harness v{version}\n',
  'init.presetTarget': '  Preset: {preset}  |  Target: {target}\n',
  'init.failed': '\n  Init failed: {error}\n',
  'init.complete': '\n  Init complete\n',
  'init.table.directories': 'Directories',
  'init.table.filesCreated': 'Files created',
  'init.table.filesMerged': 'Files merged',
  'init.table.weaveUpdated': 'Weave files updated',
  'init.table.skills': 'Skills',
  'init.table.commands': 'Commands',
  'init.table.agents': 'Agents',
  'init.merged': '  Merged {count} existing file(s) — your content was preserved.\n',
  'init.refreshed': '  Refreshed {count} weave-owned file(s).\n',
  'init.skipped': '  Skipped {count} existing file(s). Use --force to overwrite.\n',
  'init.completedWithErrors': '\n  Init completed with errors\n',
  'init.errorLine': '    - {error}',
  'init.nonInteractive': 'Running in non-interactive mode',
  'init.userCaptureActive':
    'User-scope capture is installed — skipping project hooks (weave groups swept)',
  'init.skippedInvalidJson':
    'Skipped {path}: not valid JSON. Fix or remove it, or use --force.',
  'init.backedUp': 'Backed up the previous AGENTS.md to {path}',
  'init.copyTemplatesFailed': 'Could not copy templates from {srcDir}: {error}',
  'init.pluginMcpRenamed': 'Plugin MCP server name conflict, prefixed: {renamed}',
  'init.proceed': 'Proceed? [Y/n]',
  'init.commit.question': 'Commit the outputs of this init as a single commit?',
  'init.commit.detail': 'Will commit: {paths}',
  'init.commit.preStaged': 'Staged changes already present — skipping the auto-commit (to avoid sweeping in unrelated edits).',
  'init.commit.pathIgnored': 'Ignored by .gitignore, not added: {paths}',
  'init.commit.failed': 'Commit failed: {error}',
  'init.commit.done': 'Created commit {sha} ({count} files)',
  'init.exclude.done': 'Local files registered in git exclude: {file}',
  'init.exclude.updated': 'Git exclude list updated (legacy whole-dir entries narrowed): {file}',
  'init.rerere.enabled': 'Enabled git rerere (reuse recorded conflict resolutions)',
  'init.rerere.failed': 'Failed to enable git rerere: {error}',
  'init.instruction.localCreated': 'Wrote local instruction file {file} (not version-controlled)',
  'init.instruction.agentsMerged': "Merged weave's block into {file} (codex reads shared instructions from it)",
  'init.hooksUnknownKeys': 'Ignored unknown hook event names: {keys}',
  'init.harnessUnknownKeys': 'Ignored unknown harness name(s): {keys}',
  'init.multiselect.title': 'Select harnesses to initialize (multiple allowed):',
  'init.multiselect.hint': 'Enter numbers or names (comma-separated), or press Enter for {defaults}:',
  'init.multiselect.invalid': 'Ignored unrecognized selection(s): {keys}',
  'init.noPeerFace': 'no equivalent surface',
  'init.stepSkipped': 'Skipped {step}: {reason}',
  // --- init install detection & trust prewrite ---
  'init.install.installed': '  {harness} installed ({version})',
  'init.install.versionLow': '  {harness} version {version} is below the suggested minimum {min} — run `{command}` to upgrade',
  'init.install.notFound': '  {harness} not detected',
  'init.install.confirm': 'Install {harness} now?',
  'init.install.detail': 'Will run: {command}',
  'init.install.running': '  Installing {harness}...',
  'init.install.done': '  {harness} installed ({version})',
  'init.install.verifyFailed': '  {harness} still not detected after install — run manually later: {command}',
  'init.install.declined': '  Skipped install. Run manually later: {command}',
  'init.install.npmMissing': '  npm not found — cannot auto-install. Run manually: {command}',
  'init.install.agyAuthRequired': '  agy is not authenticated — run `agy` and pick a login method (Google OAuth / API key / ADC), or configure a gateway in ~/.gemini/antigravity-cli/settings.json (modelProvider + customModels + env.GEMINI_API_KEY).',
  'init.trust.prewritten': '  Prewrote {harness} folder trust (first open won\'t ask)',
  'init.trust.failed': '  Failed to prewrite {harness} trust state (init continues): {error}',
  // --- init install-shape conflict check (provision slot) ---
  'init.provision.conflict': '  ⚠ {harness} install-shape conflict: {warning}\n    Official fix: {hint}',
  'init.provision.checkFailed': '  {harness} install-shape check failed (init continues): {error}',
  // --- CLAUDE.md managed block (generated per locale) ---
  'claudemd.rules': '## Behavioral Rules\n\n- Follow existing code conventions and patterns in this project\n- Prefer editing existing files over creating new ones\n- Don\'t add features, refactor, or introduce abstractions beyond the task\n- Three similar lines is better than a premature abstraction\n- Write no comments unless the WHY is non-obvious\n- Never write multi-paragraph explanations in code\n- Don\'t add error handling for states that can\'t happen\n\n',
  'claudemd.outputs': '## Output Location\n\n- Generated artifacts (documents, conversion results, exported files, build outputs, etc.) go under the current working directory (cwd) by default; write elsewhere only when the user specifies a path\n- weave\'s uploads directory (`$WEAVE_DATA/uploads`) is an input area — a read-only source, never a default output location; a source file living there does not mean its output belongs there\n- Temporary intermediate files may go in the system temp directory, but final deliverables must be inside cwd, with their paths stated explicitly\n\n',
  'claudemd.files': '## File Organization\n\n- Source code: `src/`\n- Tests: co-located `*.test.ts` or `__tests__/` directories\n- Config files at project root\n- Use existing directory structure — don\'t invent new top-level folders\n\n',
  'claudemd.security': '## Security\n\n- Never commit secrets, credentials, or API keys\n- Validate all user input at system boundaries\n- Don\'t introduce XSS, SQL injection, or command injection vectors\n- Prefer parameterized queries and safe APIs over string concatenation\n\n',
  'claudemd.skills': '## Skills\n\nReusable skills live in your harness\'s own skills directory (Claude Code: `.claude/skills/`): one directory per skill, each with a `SKILL.md`; invoke a skill by name when the task matches one.\n\n',
  'claudemd.sessionRef': '## Session References\n\nA `#<session id>「<session name>」` marker in a message body is **addressed to another session**, not a task for you — relay the text after it to the target session:\n\n- **Native channel first**: claude uses `SendMessage` (address by session **name**, `name [ref]` when ambiguous; the id is only an identifier — check `ListAgents` if the name does not match); codex uses `send_message_to_thread` (threadId = session id, prompt capped at 1000 bytes).\n- **Cross-harness targets (e.g. codex ↔ claude), no native channel in your host, or the target is not running**: use the `weave-relay` skill\'s daemon HTTP delivery (the target is reopened automatically).\n- If the target cannot be opened or reached, say so explicitly — never silently drop the marker.\n\n',
  'claudemd.visualize': '## Render Blocks (embedded conversation visualization)\n\nA fragment is a static HTML snapshot with data baked in. The presentation protocol belongs to weave (this section is the single presentation-layer spec); any skill only produces a fragment + a reference line — **do not put rendering knowledge into business skills**:\n\n- **Location**: the fragment must live inside a registered project root (e.g. `.weave/previews/<name>.html`) or under `{dir}`; anything else is rejected by the server. Max 2MB per file.\n- **Reference line**: on its **own line** (blank lines around it; reference lines inside code fences are kept literal and never rendered): U+E200 + `visualize` + U+E202 + `{"path":"<abs>"}` + U+E201 (suffix optional). The JSON may carry `"mode":"wide"` (adds an expand button). One Unicode plane off on the first character degrades the whole line to plain text — **generate the line with a script and paste it verbatim; never type it from memory**.\n- **Re-injection**: built into weave — the most recent reply carrying a reference line is learned and re-injected into context every turn; a deleted fragment stops the re-injection. If compaction drops it, the next turn catches it.\n- **Failure states**: a marked bad line (unparseable JSON / missing path) renders an "unavailable" placeholder; a bare `visualize` line with bad JSON is plain text. Keep the JSON faithful.\n- **Theme & width**: use semantic variables — text colors only `--foreground` / `--muted-foreground`; `--muted` is a background color, not a text color (blurry on both themes). Weave resolves the variables to the active theme\'s real values at render time — **do not use `@media (prefers-color-scheme: dark)`** (it follows the OS, not the weave theme, and clashes). Hard-coded colors don\'t track the theme (fallbacks fine, real values must come from variables). Design layouts to stay readable at ≥320px (bubbles run 320–900px): detail rows use flex+wrap+`word-break`; don\'t rely on min-content tables (they get clipped under max-width).\n- **Host fallback**: inside weave panels the render block embeds automatically — the reference line suffices. When the host\'s own UI doesn\'t parse reference lines (test: an `open_in_codex` or similar file-panel tool in the toolset), **proactively** invoke it to open the fragment in the native panel (a static snapshot — re-invoke after each update) and append a `file:///<path>` link in the reply (reopens live in an embedded browser). Neither path depends on this protocol; both work in any host.\n\n',
  'claudemd.launch': '## Launch entries (project processes)\n\nTo start or reuse this project\'s processes (dev server, build watch, local service), **check weave\'s launch entries first — do not spawn your own shell processes**:\n\n- Read `.weave/token` at the project root, then `GET https://127.0.0.1:<port>/api/launch/state` (`Authorization: Bearer $TOKEN`, port from `daemon.url` in `weave env`) to see registered entries and live instances.\n- A matching entry already has a live instance → reuse it; **do not run it again** (each run starts another instance). A matching entry is stopped → `POST /api/launch/entries/<entryId>/run`, then verify state. For external terminals, launched only means a window was opened, not that the process is still alive; verify first.\n- Nothing fits → register an entry per the `weave-launch` skill, then run it. If launch fails or the daemon is unavailable, report the reason rather than silently falling back to a background shell. Only bypass launch when the user explicitly requests it; one-off tests/builds can still use shell.\n- Full API and sandbox sizing guidance live in the `weave-launch` skill.\n\n',
  'init.removed': '  Removed {count} stale generated file(s) by marker.\n',
  // --- harness health-check message / fix ---
  'harness.instructionLinkNotMaterialised.message':
    '{agents} is a plain file containing "{claude}" — git checked the symlink out as text.',
  'harness.instructionLinkNotMaterialised.fix':
    'Enable Developer Mode, then run `git config core.symlinks true` and re-checkout the file.',
  'harness.instructionFilesDuplicated.message':
    '{claude} and {agents} are both regular files — they will drift apart.',
  'harness.instructionFilesDuplicated.fix':
    'Run `weave init` to link one to the other (the displaced file is backed up).',
  'harness.instructionLinkDangling.message': '{name} is a symlink whose target does not exist.',
  'harness.instructionLinkDangling.fix':
    'Run `weave init` to rewrite the link and the instruction file.',
  'harness.localInstructionAppend.message': '{file}: local private instructions active (stacked with the project instructions).',
  'harness.localInstructionAppend.fix': 'This file is machine-local (not version-controlled) — instructions meant to be shared go in CLAUDE.md.',
  'harness.localInstructionOverride.message': '{file}: local OVERRIDE instructions active — the host no longer reads AGENTS.md in this directory; include shared instructions here too.',
  'harness.localInstructionOverride.fix': 'After editing AGENTS.md, copy the shared instructions here for them to take effect.',
  'harness.statuslinePathUnresolved.message':
    'statusLine command does not resolve to a script path: {command}',
  'harness.statuslinePathUnresolved.fix': `Run \`weave init\` to regenerate \`${HARNESS_DIRS[HARNESS_KEYS[0]].projectDir}/settings.json\`.`,
  'harness.statuslinePathForeign.message':
    'statusLine points outside this project ({path}) — it was generated for another checkout.',
  'harness.statuslinePathForeign.fix':
    'Run `weave init` in this project to rewrite the absolute path.',
  'harness.statuslineScriptMissing.message': 'statusLine script is missing: {path}',
  'harness.statuslineScriptMissing.fix': 'Run `weave init` to regenerate it.',
  // --- instruction-link confirm / error copy ---
  'ilink.bothHaveContent': 'CLAUDE.md and AGENTS.md both contain content',
  'ilink.replaceDetail':
    'AGENTS.md will be replaced with a symlink to CLAUDE.md (the original is backed up to {backupDir}).',
  'ilink.linkFailed': 'Could not create {link} -> {target} ({path}): {detail}',
  'ilink.symlinkNotAllowed':
    'this system does not allow symlinks without elevation. On Windows, enable Developer Mode (Settings > System > For developers) or run weave init from an elevated shell, then retry.',
};
