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
      'List sessions with full fields (status, harness, model, liveness, activity timestamps, terminal placement...). Returns { sessions: SessionRow[], modelCatalog }.',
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
      'Get one session row (same fields as list_sessions). Returns { session }; throws when the id is unknown.',
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { session: SESSION_REF }, required: ['session'] },
  },
  {
    name: 'send_message',
    description:
      'Send a prompt message to a session (goes through the prompt delivery channel; the message appears in the target session as if from another session, NOT as the user). First check whether the target is the same agent (same harness as you): for same-agent sessions always use the host\'s native channel (claude: SendMessage by peer name; codex: send_message_to_thread) — if the target is stopped, reopen it first with open_terminal and wait until ready (SessionStart / ListAgents shows it), then send natively; if the name does not match a ListAgents row, align rows by weave title / start time / recent activity before sending. Use this tool only when the target is a different agent/harness, cross-machine, or the host\'s native channel is unavailable. A target that is not running is automatically reopened first (resumed in a terminal) and waited until the host reports ready (SessionStart hook event, up to 15s; falls back to a live process registry) — you do NOT need to open it yourself; if reopening or waiting for readiness fails the send is rejected with the reason (502). Cross-machine: set sessionId to `peer:<peerName>/<sessionId>` to deliver into a session on a paired remote machine (peer name as configured in the dashboard federation settings; the remote session id is discoverable via the federation call service `sessions.list`) — the remote session then acts on it with its own local tools. In the text you may add recipient annotations `#<sessionId>「<session name>」` — these are labels for the target model to forward via its own native SendMessage; weave does not deliver them itself. Fast repeated sends to one session can be rejected (strict 1 send / 1 ack). Delivery success only means "handed over" — poll get_message_status to confirm the target host actually started/completed the turn (acked / executed). Returns { ok, messageId, status, message }.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'text'],
      properties: {
        sessionId: { type: 'string' },
        text: { type: 'string', description: 'max 200000 chars; long text is pasted as one block' },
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
      'Check whether a sent message was actually picked up by the target host: status (pending | delivering | delivered | failed | timeout), acked (the target session accepted the prompt — its own UserPromptSubmit matched), executed (an orchestration-driven turn driven by this message finished; manual sends have no writer for this and stay null), plus timestamps (at / settledAt / completedAt) and via (socket | queue | relay | terminal). Throws 404 when the id is unknown or the row already aged out of the in-flight view — history lives in the session transcript.',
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
      'Present an interactive MCP App form card to the user (dropdown/select, radio, checkbox/multi-select, text, textarea, number, confirm) and let them submit answers directly from the card. Use this instead of asking structured multiple-choice questions in plain chat. Returns { ok: true, awaitingUser: true } immediately; the user submission arrives later as a normal user message, so stop after calling this tool and wait for that message. Provide concise labels/options; use allowOther for a free-text fallback.',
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
      'List sessions with a pending blocking question (AskUserQuestion / plan approval / permission dialog). Returns { questions: QuestionEntry[] }; each entry has sessionId, questions (with questionKey and options), mode. The result is rendered as an interactive MCP App card where the user can select options or type an answer; selections submit through answer_question.',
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
      'Answer a pending blocking question: per question, pick option indices (multi-select allowed, empty = unanswered) and optionally text for a free-input row. Keys are composed server-side and typed into the terminal pane. Returns { ok, sessionId }; 409 when the session has no pending question.',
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
      'Interrupt a running session (key ladder: kitty Esc, raw Esc, Ctrl+B). Always 200; confirmed=false means the keys were sent but the host did not stop yet (the transcript marker lands 10-29s later). Returns { ok, sessionId, confirmed }.',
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
      'Subscribe to a session: fire once (times, default 1) when it goes idle / ends a turn / has a failed delivery. Optional notify text. Returns { ok, watchId, watch }; 409 when the harness supports no such signal.',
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
      'Summarize file changes made by the session (per file: additions/deletions/counts, clamped previews; diff computed by the caller). Optional since/until ISO window (default = the whole conversation). Returns { files: [...] , hunks, truncated } — files:null with a reason when the harness has no edit surface.',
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
      'Live sub-activity of a session: subagents (with transcripts), task lists, background shells. Observation only. Returns the activity account; empty/unsupported harnesses return their natural empty shape.',
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'set_model',
    description:
      "Switch the session's model via the host's own `/model <name>` built-in command (session-scoped, not persisted). The model name is typed into the terminal pane. Returns { ok, sessionId }; non-ok when the session is busy or has no terminal channel.",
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
      "Set the session's thinking effort level via `/effort <level>` (closed vocabulary per harness — e.g. claude low/medium/high; an off-list level is rejected 400 without typing keys). Returns { ok, sessionId }.",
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
      'Manually resend a failed or delivered-but-unacked prompt message (also releases the delivery stall gate for that session). Returns { ok, messageId, status }; 409 when the message is not in a resolvable state.',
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
      'Remove a message row from the in-flight delivery view (a queued pending row = cancel the send; a stall cause row = removing it releases the gate). Returns { ok }; 404 when already gone.',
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
      'Ask a quick side question in the host\'s side-conversation panel (/btw for claude): the answer does not enter the main transcript and never interrupts the running turn. Requires the session to be idle (busy → 409). Returns { ok, sideQuestion }.',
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
      'History of side questions asked in a session (weave\'s own record — the host panel is ephemeral). Newest first, limit default 20 max 100, beforeId for pagination. Returns { sideQuestions: [...] }.',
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
      "The plan text the model most recently submitted via ExitPlanMode (waiting for user approval), extracted from events/transcript. Returns { plan: { at, text } | null } — null when no plan is pending or the harness has no plan surface.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'list_commands',
    description:
      "Slash-command candidates of the session's host (built-ins + custom commands + skills, discovery per harness), with the input-mode table (which sigils are host-executed, e.g. claude's `!` bash mode). Returns { supported, commands, inputModes }.",
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string' } } },
    outputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'open_terminal',
    description:
      "Open this session in a terminal (interactive resume, e.g. `claude --resume <id>`), spawned detached from the daemon. By default (wait=true) it waits until the session reports ready — a SessionStart hook event after the spawn baseline, up to 15s, falling back to a live process registry — and returns ack: 'session-start' (truly in the session) or 'registry' (process alive only); if it never becomes ready the call fails with 504 and the reason. Pass wait=false to return immediately after spawning (no ack). A restored session is ready for native SendMessage only once ack is 'session-start' (or ListAgents shows it). Optional target = a targetId from the projects service's list_terminals to attach into that exact tab as a split (enumerable presets only — wezterm/wt/Terminal.app); omitted = automatic placement (reuse the project's tab or open a new window). A gone or full target fails with the reason instead of silently moving elsewhere. Returns { ok, sessionId, command, cwd, target?, instanceId?, ack? }.",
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
      "Rename a session (the effective title used by list_sessions, search and the dashboard). For hosts with a title-write surface (codex) the host-side name is set first and the DB row follows; for others the title lands immediately in the DB and is synced to the host via the pending-title pipeline on the next hook event. Idempotent: renaming to the current effective title clears any pending rename instead. Returns { session }; 404 when the id is unknown, 400 when the title is empty or over 200 chars.",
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
      "Global search across all projects with GitHub-search-style syntax: `:file` (filenames only), `:content` (file contents only), `:chat-message` (chat messages) content scopes; `:project:<name|id>` filters by project (repeatable = union, omitted = all projects); `:session:<name|id>` filters by session; `\"quoted phrase\"` matches exactly, `-word` excludes. Empty q or filters-only returns an empty result. Omit group for the aggregate response { q, sessions, messages, files, content, truncated, pages }; pass group + optional cursor/limit/budgetMs for lazy paged results { q, group, searchId, items, page: { hasMore, nextCursor, nextOffset, total, truncated, pending, skippedProjects } } (cursor comes from page.nextCursor; 410 when expired). Message/content hits carry a text window with offset — this tool locates, transcript reading goes through list_events with sessionId.",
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
] as const satisfies readonly McpToolDef[];
