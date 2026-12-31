import type { ToolPreview, ToolPreviewField, ToolPreviewInput, ToolPreviewSurface } from '../driver/tool-preview.js';
import {
  clipPreviewText,
  flatPreview,
  genericToolPreview,
  previewOpenHint,
  previewRecord,
  previewScalar,
  toolResultTextOf,
} from '../shared/tool-preview.js';

export const CODEX_TOOL_PREVIEW: ToolPreviewSurface = {
  toolPreviewOf(event: ToolPreviewInput): ToolPreview | null {
    const name = event.toolName;
    if (!name) return null;
    const input = previewRecord(event.toolInput);
    if (!input) return genericToolPreview(event);
    if (name === 'exec_command') {
      const command = previewScalar(input.command);
      const preview: ToolPreview = {
        name,
        summary: command ? flatPreview(`${name} ${command}`) : name,
        ...(command ? { body: clipPreviewText(command) } : {}),
      };
      const fields: ToolPreviewField[] = [];
      const cwd = previewScalar(input.cwd);
      if (cwd) fields.push({ label: 'cwd', value: clipPreviewText(cwd, 180) });
      const response = previewRecord(event.toolResponse);
      const exitCode = previewScalar(response?.exit_code);
      if (exitCode) fields.push({ label: 'exit_code', value: exitCode });
      const status = previewScalar(response?.status);
      if (status) fields.push({ label: 'status', value: status });
      if (fields.length > 0) preview.fields = fields;
      const result = toolResultTextOf(event);
      if (result) preview.result = result;
      if (previewOpenHint('Bash', undefined, command ?? undefined, result ?? undefined)) preview.opensPreview = true;
      return preview;
    }
    if (name === 'apply_patch') {
      const paths = Array.isArray(input.paths)
        ? input.paths.filter((v): v is string => typeof v === 'string')
        : [];
      const primary = paths.length > 0 ? clipPreviewText(paths.join(', '), 240) : undefined;
      const preview: ToolPreview = {
        name,
        summary: primary ? flatPreview(`${name} ${primary}`) : name,
        ...(primary ? { primary } : {}),
      };
      const result = toolResultTextOf(event);
      if (result) preview.result = result;
      return preview;
    }
    return genericToolPreview(event);
  },
};
