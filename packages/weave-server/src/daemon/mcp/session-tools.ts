import type { McpToolDef } from './registry.js';
import { ANSWER_QUESTIONS_URI, REQUEST_USER_INPUT_URI } from './builtin-cards.js';

/**
 * 会话域内置 MCP 服务的工具声明（schema 与说明）；请求映射与回包整形在 sessions.ts。
 */

const SESSION_REF = { type: 'object', additionalProperties: true } as const;
const QUESTION_REF = { type: 'object', additionalProperties: true } as const;

export const SESSIONS_TOOLS = [
  {
    name: 'list_sessions',
    description:
      "List sessions with status, harness, model, liveness, timestamps, terminal placement and project fields. Before dispatching work, confirm target project ownership with verify_session_target; ListAgents names are not project ownership.",
    inputSchema: { type: 'object', properties: { projectId: { type: 'number' } } },
    outputSchema: {
      type: 'object',
      properties: {
        sessions: { type: 'array', items: SESSION_REF },
        modelCatalog: { type: 'object', additionalProperties: true },
      },
      required: ['sessions'],
    },
  },
  {
    name: 'get_session',
    description:
      "Get one session row (same fields as list_sessions; throws if unknown). Confirm project ownership before dispatching work.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { session: SESSION_REF }, required: ['session'] },
  },
  {
    name: 'verify_session_target',
    description:
      "Read-only preflight: verify a session belongs to the intended project before sending. Pass sessionId (weave id, never a ListAgents name) and at least one of expectedProjectId / expectedProjectPath. ok=false reasons: session-without-project, project-not-found, project-id-mismatch, project-path-mismatch. On mismatch do not send; create a session in the intended project instead.",
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        expectedProjectId: { type: 'number', description: 'Intended project id from list_projects/get_project' },
        expectedProjectPath: { type: 'string', description: 'Intended project root path from list_projects/get_project' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        reason: { type: 'string' },
        session: { type: ['object', 'null'], additionalProperties: true },
        project: { type: ['object', 'null'], additionalProperties: true },
      },
      required: ['ok', 'reason', 'session', 'project'],
    },
  },
  {
    name: 'send_message',
    description:
      "Send a prompt message to a session (the target sees it as from another session, NOT the user). Verify target project ownership with verify_session_target; pass expectedProjectId and/or expectedProjectPath so mismatch returns 409 project-mismatch, or create a session in the intended project; for same-agent sessions always use the host native channel (claude: SendMessage by peer name; codex: send_message_to_thread): if stopped, reopen with open_terminal and wait for ready (SessionStart / ListAgents), then send natively. Use this tool only when the target is a different agent/harness, cross-machine, or the host native channel is unavailable. Dead targets are reopened automatically and waited up to 15s for SessionStart (502 on failure). Cross-machine: sessionId `peer:<peerName>/<sessionId>`. Text may include `#<sessionId>「<session name>」` annotations (not forwarded by weave). Delivery means handed over, not executed; poll get_message_status. Fast repeated sends are rejected (1 send / 1 ack).",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'text'],
      properties: {
        sessionId: { type: 'string' },
        text: { type: 'string', description: 'max 200000 chars; long text is pasted as one block' },
        expectedProjectId: { type: 'number', description: 'When set, server returns 409 project-mismatch unless the target session belongs to this project id' },
        expectedProjectPath: { type: 'string', description: 'When set, server returns 409 project-mismatch unless the target session project path matches' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        messageId: { type: 'string' },
        status: { type: 'string' },
        message: { type: ['string', 'null'] },
      },
      required: ['ok'],
    },
  },
  {
    name: 'get_message_status',
    description:
      "Check delivery status of a sent message: acked (target accepted the prompt), executed (orchestration-driven turn finished; null for manual sends), timestamps and via. 404 when unknown or aged out of the in-flight view.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'messageId'],
      properties: {
        sessionId: { type: 'string' },
        messageId: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'delivering', 'running', 'injected', 'delivered', 'succeeded', 'failed', 'timeout'] },
        executed: { type: 'boolean' },
        acked: { type: 'boolean' },
        at: { type: 'string' },
        settledAt: { type: 'string' },
        completedAt: { type: 'string' },
        via: { type: 'string', enum: ['socket', 'queue', 'relay', 'terminal'] },
      },
      required: ['status', 'executed'],
    },
  },
  {
    name: 'request_user_input',
    description:
      "Show an interactive MCP App form card (select/radio/checkbox/multi-select/text/textarea/number/confirm) instead of asking structured choices in chat. Returns immediately with awaitingUser; stop and wait for the user's answer as a normal user message. Use allowOther for free text.",
    inputSchema: {
      type: 'object',
      required: ['title', 'fields'],
      properties: {
        title: { type: 'string', description: 'Card title' },
        description: { type: 'string', description: 'Optional short explanation' },
        submitLabel: { type: 'string', description: 'Optional submit button label' },
        fields: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            required: ['id', 'label', 'type'],
            properties: {
              id: { type: 'string', description: 'Stable field id' },
              label: { type: 'string' },
              type: {
                type: 'string',
                enum: ['select', 'radio', 'checkbox', 'multi-select', 'text', 'textarea', 'number', 'confirm'],
              },
              description: { type: 'string' },
              required: { type: 'boolean' },
              placeholder: { type: 'string' },
              default: {},
              allowOther: { type: 'boolean', description: 'Allow a free-text Other answer' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['value', 'label'],
                  properties: {
                    value: { type: 'string' },
                    label: { type: 'string' },
                    description: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, awaitingUser: { type: 'boolean' } },
      required: ['ok'],
    },
    _meta: {
      ui: { resourceUri: REQUEST_USER_INPUT_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'list_questions',
    description:
      "List sessions with a pending blocking question (AskUserQuestion/plan approval/permission). Rendered as an interactive MCP App card; card selections submit through answer_question.",
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: { questions: { type: 'array', items: QUESTION_REF } },
      required: ['questions'],
    },
    _meta: {
      ui: { resourceUri: ANSWER_QUESTIONS_URI, visibility: ['model', 'app'] },
    },
  },
  {
    name: 'answer_question',
    description:
      "Answer a pending blocking question: pick option indices per question (multi-select allowed) and optional text for free-input rows. 409 when no pending question.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'answers'],
      properties: {
        sessionId: { type: 'string' },
        answers: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['questionKey', 'options'],
            properties: {
              questionKey: { type: 'string' },
              options: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 32 },
              text: { type: 'string' },
            },
          },
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, sessionId: { type: 'string' } },
      required: ['ok'],
    },
  },
  {
    name: 'interrupt_session',
    description:
      "Interrupt a running session via key ladder (kitty Esc, raw Esc, Ctrl+B); confirmed=false means keys were sent but the host did not stop yet.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, sessionId: { type: 'string' }, confirmed: { type: 'boolean' } },
      required: ['ok', 'sessionId'],
    },
  },
  {
    name: 'watch_session',
    description:
      "Subscribe to a session: fire once (or times) on idle/turnEnd/messageFailed, optional notify text. 409 when the harness has no such signal.",
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        on: { type: 'array', items: { type: 'string', enum: ['idle', 'turnEnd', 'messageFailed'] }, minItems: 1 },
        notify: { type: 'string' },
        times: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        watchId: { type: 'number' },
        watch: { type: 'object', additionalProperties: true },
      },
      required: ['ok', 'watchId'],
    },
  },
  {
    name: 'get_session_edits',
    description:
      "Summarize session file changes (per-file counts and clamped previews; caller computes diff). Optional since/until ISO window; files=null with reason when unsupported.",
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        since: { type: 'string', description: 'ISO timestamp, exclusive lower bound' },
        until: { type: 'string', description: 'ISO timestamp, inclusive upper bound' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        files: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
        hunks: { type: 'number' },
        truncated: { type: 'boolean' },
        reason: { type: 'string' },
      },
      required: ['files'],
    },
  },
  {
    name: 'get_session_activity',
    description:
      "Live session sub-activity: subagents, task lists, background shells. Observation only; unsupported harnesses return an empty shape.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'set_model',
    description:
      "Switch model via host `/model <name>` (session-scoped, typed into the terminal; non-ok when busy or no terminal channel).",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'model'],
      properties: { sessionId: { type: 'string' }, model: { type: 'string' } },
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, sessionId: { type: 'string' } },
      required: ['ok'],
    },
  },
  {
    name: 'set_effort',
    description:
      "Set thinking effort via `/effort <level>` (closed per-harness vocabulary; off-list rejected 400).",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'level'],
      properties: { sessionId: { type: 'string' }, level: { type: 'string' } },
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, sessionId: { type: 'string' } },
      required: ['ok'],
    },
  },
  {
    name: 'resend_message',
    description:
      "Resend a failed or delivered-but-unacked message and release its delivery stall gate; 409 when not resolvable.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'messageId'],
      properties: { sessionId: { type: 'string' }, messageId: { type: 'string' } },
    },
    outputSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, messageId: { type: 'string' }, status: { type: 'string' } },
      required: ['ok'],
    },
  },
  {
    name: 'dismiss_message',
    description:
      "Remove a message row from the in-flight delivery view (pending = cancel; stall cause releases gate). 404 when already gone.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'messageId'],
      properties: { sessionId: { type: 'string' }, messageId: { type: 'string' } },
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  },
  {
    name: 'send_side_question',
    description:
      "Ask a quick side question in the host side-conversation panel (e.g. claude /btw); answer does not enter the main transcript. Requires an idle session (409 if busy).",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'question'],
      properties: { sessionId: { type: 'string' }, question: { type: 'string' } },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'list_side_questions',
    description:
      "History of side questions in a session (weave record; host panel is ephemeral), newest first; limit default 20/max 100, beforeId pagination.",
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        limit: { type: 'number' },
        beforeId: { type: 'number' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'get_plan',
    description:
      "Latest plan text submitted via ExitPlanMode (pending approval), or null when none/harness has no plan surface.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'list_commands',
    description:
      "Host slash-command candidates (built-ins/custom/skills) with input-mode table (e.g. claude `!` bash mode).",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'open_terminal',
    description:
      "Open this session in a terminal (interactive resume, detached). By default wait=true waits for ready (SessionStart after spawn or live registry, up to 15s) and returns ack: session-start|registry; wait=false returns immediately. Failures return 504 with the reason. Optional target from list_terminals attaches as a split; gone/full targets fail with reason. A restored session is ready for native SendMessage once ack is session-start or ListAgents shows it.",
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        target: { type: 'string', description: 'targetId from list_terminals — attach into that tab as a split' },
        wait: {
          type: 'boolean',
          description: 'wait until the session reports ready (SessionStart, up to 15s) and return ack; default true',
        },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        ack: { type: 'string', enum: ['session-start', 'registry'] },
      },
      additionalProperties: true,
    },
  },
  {
    name: 'rename_session',
    description:
      "Rename a session (effective title used by list_sessions/search/dashboard). Host title syncs (codex first, others via pending-title). Idempotent; 404 unknown, 400 empty/>200 chars.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'title'],
      properties: {
        sessionId: { type: 'string' },
        title: { type: 'string', description: 'new effective title, 1-200 chars (use the current task, e.g. "fix login race")' },
      },
    },
    outputSchema: { type: 'object', properties: { session: SESSION_REF }, required: ['session'] },
  },
  {
    name: 'search',
    description:
      "Global search with GitHub-style syntax: `:file`, `:content`, `:chat-message`, `:project:<name|id>`, `:session:<name|id>`, quoted phrases, `-word` exclusion. Omit group for aggregate; pass group+cursor/limit/budgetMs for lazy paging (410 expired). Text hits locate matches; read transcripts via list_events with sessionId.",
    inputSchema: {
      type: 'object',
      required: ['q'],
      properties: {
        q: { type: 'string', description: 'query string, e.g. `deploy :content :project:weave` or `"exact phrase" -:chat-message`' },
        group: { type: 'string', enum: ['sessions', 'messages', 'files', 'content'], description: 'lazy paged single group; omit for aggregate response' },
        cursor: { type: 'string', description: 'nextCursor from the previous page' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        budgetMs: { type: 'integer', minimum: 1, maximum: 5000 },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'get_session_project_context',
    description:
      "Read this session's cross-project metadata (primary project, related projectIds, revision) — superagent host sessions only. Read-only; no user edit UI.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'save_session_project_context',
    description:
      "Replace this session's related projectIds (CAS with revision; primary project cannot be changed). Pass revision from get_session_project_context; on conflict returns ok=false with revision_conflict and currentRevision — re-read, merge and retry. Superagent host sessions only; no user edit UI.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'revision', 'projectIds'],
      properties: {
        sessionId: { type: 'string' },
        revision: { type: 'number' },
        projectIds: { type: 'array', items: { type: 'number' }, description: 'ordered unique related project ids (<=50, excludes primary)' },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'consider_session_project_context',
    description:
      "Ask the configured decision model whether candidate projects are genuinely needed as related work context for the session's latest user prompt. Deterministic yes (P>=0.7) adds them via revision CAS; P<=0.3 skips; uncertain stays undecided. Returns {decided:'decision-model'|'agent', added, skipped, undecided, reason?}; when the decision model is unavailable/undecided the agent decides and saves via save_session_project_context. Never guesses primary.",
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'candidateProjectIds'],
      properties: {
        sessionId: { type: 'string' },
        candidateProjectIds: { type: 'array', items: { type: 'number' } },
      },
    },
    outputSchema: { type: 'object', additionalProperties: true },
    _meta: { ui: { visibility: ['model'] } },
  },
] as const satisfies readonly McpToolDef[];
