import type { ToolPreview, ToolPreviewField, ToolPreviewInput } from '../driver/tool-preview.js';

export const TOOL_PREVIEW_TEXT_MAX = 1200;

export const clipPreviewText = (v: string, max = TOOL_PREVIEW_TEXT_MAX): string => {
  const t = v.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

export const flatPreview = (v: string): string => v.replace(/\s+/g, ' ').trim();

export const firstPreviewLine = (v: string): string => {
  for (const line of v.split(/\r?\n/)) {
    const t = flatPreview(line);
    if (t) return t;
  }
  return '';
};

export const previewRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export const previewScalar = (v: unknown): string | null => {
  if (typeof v === 'string') return v.trim() ? v : null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
};

/** 工具结果/报错文本（PostToolUse / PostToolUseFailure 的通用形状）。 */
export function toolResultTextOf(input: ToolPreviewInput): string | null {
  if (input.eventType === 'PostToolUseFailure') {
    const err =
      previewScalar(previewRecord(input.raw)?.error) ??
      previewScalar(previewRecord(input.toolResponse)?.error);
    return err ? clipPreviewText(err) : null;
  }
  if (input.eventType !== 'PostToolUse') return null;
  const resp = input.toolResponse;
  if (typeof resp === 'string') return resp.trim() ? clipPreviewText(resp, 600) : null;
  const r = previewRecord(resp);
  if (!r) return null;
  const parts: string[] = [];
  if (typeof r.stdout === 'string' && r.stdout.trim()) parts.push(r.stdout.trim());
  if (typeof r.stderr === 'string' && r.stderr.trim()) parts.push(r.stderr.trim());
  if (parts.length > 0) return clipPreviewText(parts.join('\n'));
  const err = previewScalar(r.error) ?? previewScalar(r.message);
  if (err) return clipPreviewText(err, 800);
  if (typeof r.content === 'string' && r.content.trim()) return clipPreviewText(r.content, 600);
  return null;
}

const SHELL_INSPECTORS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'git', 'cat', 'head', 'tail', 'ls', 'dir',
  'which', 'where', 'echo', 'printf', 'sed', 'awk', 'find', 'stat', 'file', 'wc', 'sort',
  'uniq', 'cut', 'type', 'test', 'readlink', 'realpath', 'tree', 'env',
]);

const SHELL_NOOPS = new Set(['cd', 'pushd', 'popd', 'set', 'export', 'true', 'false']);

function shellSegments(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote && command[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      out.push(cur);
      cur = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      out.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function shellWords(segment: string): string[] {
  const words: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let pending = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      pending = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      pending = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (pending) {
        words.push(cur);
        cur = '';
        pending = false;
      }
      continue;
    }
    cur += ch;
    pending = true;
  }
  if (pending) words.push(cur);
  return words;
}

const baseName = (word: string): string => word.split(/[\\/]/).pop()?.toLowerCase() ?? '';

function isPlaywrightCliBin(word: string): boolean {
  const base = baseName(word);
  return base === 'playwright-cli' || base === 'playwright-cli.cmd' || base === 'playwright-cli.exe' || base === 'playwright-cli.js';
}

function playwrightCliState(command: string): 'run' | 'help' | null {
  let sawHelp = false;
  let sawRun = false;
  for (const segment of shellSegments(command)) {
    const words = shellWords(segment);
    let i = 0;
    while (i < words.length) {
      const word = words[i]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        i += 1;
        continue;
      }
      const base = baseName(word);
      if (isPlaywrightCliBin(word)) {
        const rest = words.slice(i + 1);
        const help =
          rest.length === 0 ||
          rest.some((a) => /^(?:--help|-h|--version|-V)$/.test(a)) ||
          /^help$/i.test(rest[0]!);
        if (help) sawHelp = true;
        else sawRun = true;
        break;
      }
      if (base === 'npx' || base === 'pnpx' || base === 'bunx') {
        i += 1;
        while (words[i]?.startsWith('-')) i += 1;
        continue;
      }
      if (base === 'pnpm' || base === 'yarn' || base === 'npm') {
        i += 1;
        if (words[i] === 'exec' || words[i] === 'dlx') i += 1;
        while (words[i]?.startsWith('-')) i += 1;
        continue;
      }
      if (base === 'env') {
        i += 1;
        while (words[i]?.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? '')) i += 1;
        continue;
      }
      if (base === 'timeout') {
        i += 2;
        continue;
      }
      if (base === 'winpty' || base === 'nohup' || base === 'exec' || base === 'command' || base === 'sudo') {
        i += 1;
        while (words[i]?.startsWith('-')) i += 1;
        continue;
      }
      if (base === 'cmd' && /^\/c$/i.test(words[i + 1] ?? '')) {
        i += 2;
        continue;
      }
      break;
    }
  }
  if (sawRun) return 'run';
  return sawHelp ? 'help' : null;
}

function isShellInspectionCommand(command: string): boolean {
  let meaningful = 0;
  for (const segment of shellSegments(command)) {
    const words = shellWords(segment);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1;
    if (i >= words.length) continue;
    const base = baseName(words[i]!);
    if (!base || SHELL_NOOPS.has(base)) continue;
    meaningful += 1;
    if (!SHELL_INSPECTORS.has(base)) return false;
  }
  return meaningful > 0;
}

export function previewOpenHint(toolName: string, skill?: string, command?: string, result?: string): boolean {
  if (/computer|cua_repl/i.test(toolName) || toolName.startsWith('mcp__playwright__')) return true;
  if (skill && /playwright/i.test(skill)) return true;
  const cli = command ? playwrightCliState(command) : null;
  if (cli === 'run') return true;
  if (
    command &&
    result &&
    cli !== 'help' &&
    !isShellInspectionCommand(command) &&
    (/^[ \t]*(?:\[[^\]\n]+\][ \t]*|[$>›][ \t]*)?(?:npx[ \t]+)?playwright-cli(?:[ \t]|$)/m.test(result) ||
      /(?:^|\s)--remote-debugging-port=\d+(?=\s|$)/m.test(result))
  ) {
    return true;
  }
  return false;
}

const GENERIC_PREFERRED_KEYS = [
  'file_path',
  'path',
  'notebook_path',
  'skill',
  'pattern',
  'url',
  'query',
  'command',
  'description',
  'sessionId',
  'taskId',
  'task_id',
  'shell_id',
  'id',
  'name',
] as const;

/** 未知工具的降级解析：只取标量参数 + 通用结果，不涉及任何宿主专有键形。 */
export function genericToolPreview(input: ToolPreviewInput): ToolPreview | null {
  const name = input.toolName;
  if (!name) return null;
  const preview: ToolPreview = { name, summary: name };
  const result = toolResultTextOf(input);
  if (previewOpenHint(name, undefined, undefined, result ?? undefined)) preview.opensPreview = true;
  if (typeof input.toolInput === 'string' && input.toolInput.trim()) {
    const primary = clipPreviewText(input.toolInput, 240);
    preview.primary = primary;
    preview.summary = flatPreview(`${name} ${primary}`);
    if (result) preview.result = result;
    return preview;
  }
  const obj = previewRecord(input.toolInput);
  if (obj) {
    let primaryKey: string | null = null;
    for (const key of GENERIC_PREFERRED_KEYS) {
      const s = previewScalar(obj[key]);
      if (s) {
        preview.primary = clipPreviewText(s, 200);
        primaryKey = key;
        break;
      }
    }
    const fields: ToolPreviewField[] = [];
    for (const [key, value] of Object.entries(obj)) {
      if (fields.length >= 6) break;
      if (key === primaryKey || key === 'content' || key === 'old_string' || key === 'new_string') continue;
      const s = previewScalar(value);
      if (s) fields.push({ label: key, value: clipPreviewText(s, 180) });
    }
    if (fields.length > 0) preview.fields = fields;
    if (!preview.primary && typeof obj.prompt === 'string' && obj.prompt.trim()) {
      preview.body = clipPreviewText(obj.prompt);
    }
    const arg = preview.primary ?? (preview.body ? firstPreviewLine(preview.body) : '');
    if (arg) preview.summary = flatPreview(`${name} ${arg}`);
  }
  if (result) preview.result = result;
  return preview;
}
