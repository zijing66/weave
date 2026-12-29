import type { ArtifactCandidate, ArtifactsSurface } from '../driver/artifacts.js';
import {
  extractArtifactTokens,
  objOf,
  scanTranscriptLines,
  stringOfTextParts,
} from '../shared/transcript-artifacts.js';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function pathOfToolInput(toolName: string, input: Record<string, unknown>): string | null {
  if (!WRITE_TOOLS.has(toolName)) return null;
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export const CLAUDE_ARTIFACTS: ArtifactsSurface = {
  async sessionArtifacts({ transcriptPath, offset, tail, extensions }) {
    const toolNames = new Map<string, string>();
    return scanTranscriptLines(transcriptPath, { offset, tail, extensions }, (line, out) => {
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"') && !line.includes('"text"')) return;
      let entry: { timestamp?: unknown; message?: { content?: unknown } };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        return;
      }
      const at = typeof entry.timestamp === 'string' ? entry.timestamp : null;
      const content = entry.message?.content;
      if (!Array.isArray(content)) return;
      for (const raw of content) {
        const part = objOf(raw);
        const type = typeof part.type === 'string' ? part.type : '';
        if (type === 'tool_use') {
          const toolName = typeof part.name === 'string' ? part.name : '';
          const id = typeof part.id === 'string' ? part.id : '';
          if (id && toolName) toolNames.set(id, toolName);
          const input = objOf(part.input);
          const written = pathOfToolInput(toolName, input);
          if (written) {
            out.push({
              path: written,
              at,
              kind: 'write',
              ...(toolName ? { toolName } : {}),
              snippet: `${toolName} ${written}`.slice(0, 220),
            });
          }
          if (toolName === 'Bash' && typeof input.command === 'string') {
            for (const token of extractArtifactTokens(input.command, extensions)) {
              out.push({ path: token.path, at, kind: 'command', toolName, snippet: token.snippet });
            }
          }
          continue;
        }
        if (type === 'tool_result') {
          const id = typeof part.tool_use_id === 'string' ? part.tool_use_id : '';
          const toolName = toolNames.get(id) ?? '';
          const text = stringOfTextParts(part.content);
          for (const token of extractArtifactTokens(text, extensions)) {
            const kind: ArtifactCandidate['kind'] = toolName === 'Bash' ? 'command' : 'mention';
            out.push({ path: token.path, at, kind, ...(toolName ? { toolName } : {}), snippet: token.snippet });
          }
          continue;
        }
        if (type === 'text' && typeof part.text === 'string') {
          for (const token of extractArtifactTokens(part.text, extensions)) {
            out.push({ path: token.path, at, kind: 'mention', snippet: token.snippet });
          }
        }
      }
    });
  },
};
