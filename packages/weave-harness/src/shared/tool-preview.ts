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

export function previewOpenHint(toolName: string, skill?: string, command?: string, result?: string): boolean {
  if (/computer|cua_repl/i.test(toolName) || toolName.startsWith('mcp__playwright__')) return true;
  if (skill && /playwright/i.test(skill)) return true;
  if (command && /(^|[^.\w-])playwright-cli(?=\s|$)/.test(command)) return true;
  if (result && /(^|[^.\w-])playwright-cli(?=\s|$)|--remote-debugging-port=\d+/.test(result)) return true;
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
