import type { ToolPreviewInput, ToolPreviewSurface } from '../driver/tool-preview.js';
import { genericToolPreview } from '../shared/tool-preview.js';

export const ANTIGRAVITY_TOOL_PREVIEW: ToolPreviewSurface = {
  toolPreviewOf(event: ToolPreviewInput) {
    return genericToolPreview(event);
  },
};
