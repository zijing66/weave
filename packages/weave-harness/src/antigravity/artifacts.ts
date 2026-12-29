import type { ArtifactCandidate, ArtifactsSurface } from '../driver/artifacts.js';
import { extractArtifactTokens, objOf, scanTranscriptLines } from '../shared/transcript-artifacts.js';

const WRITE_TOOL = /write|edit|create|patch|save|replace|append/i;
const COMMAND_TOOL = /command|shell|run|bash|exec|terminal/i;
const PATH_KEYS = ['path', 'file_path', 'FilePath', 'filePath', 'target_file', 'absolute_path', 'AbsolutePath', 'notebook_path'];

function pathFields(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || value == null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        pathFields(JSON.parse(trimmed), out, depth + 1);
      } catch {
        /* not JSON */
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) pathFields(item, out, depth + 1);
    return;
  }
  const obj = objOf(value);
  for (const [key, raw] of Object.entries(obj)) {
    if (PATH_KEYS.includes(key) && typeof raw === 'string' && raw.trim()) out.push(raw.trim());
    else if (typeof raw === 'object') pathFields(raw, out, depth + 1);
  }
}

export const ANTIGRAVITY_ARTIFACTS: ArtifactsSurface = {
  async sessionArtifacts({ transcriptPath, offset, tail, extensions }) {
    return scanTranscriptLines(transcriptPath, { offset, tail, extensions }, (line, out) => {
      if (!line.includes('"PLANNER_RESPONSE"')) return;
      let entry: { type?: unknown; created_at?: unknown; content?: unknown; tool_calls?: unknown };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        return;
      }
      if (entry.type !== 'PLANNER_RESPONSE') return;
      const at = typeof entry.created_at === 'string' ? entry.created_at : null;
      if (typeof entry.content === 'string') {
        for (const token of extractArtifactTokens(entry.content, extensions)) {
          out.push({ path: token.path, at, kind: 'mention', snippet: token.snippet });
        }
      }
      const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      for (const rawCall of calls) {
        const call = objOf(rawCall);
        const name = typeof call.name === 'string' ? call.name : typeof call.tool === 'string' ? call.tool : '';
        const rawArgs = call.args ?? call.arguments ?? call.input;
        const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? '');
        const paths: string[] = [];
        pathFields(rawArgs, paths);
        const writes = WRITE_TOOL.test(name);
        for (const path of paths) {
          out.push({
            path,
            at,
            kind: writes ? 'write' : 'mention',
            ...(name ? { toolName: name } : {}),
            snippet: `${name} ${path}`.trim().slice(0, 220),
          });
        }
        const kind: ArtifactCandidate['kind'] = COMMAND_TOOL.test(name) ? 'command' : 'mention';
        for (const token of extractArtifactTokens(args, extensions)) {
          if (paths.some((p) => p.toLowerCase() === token.path.toLowerCase())) continue;
          out.push({ path: token.path, at, kind, ...(name ? { toolName: name } : {}), snippet: token.snippet });
        }
      }
    });
  },
};
