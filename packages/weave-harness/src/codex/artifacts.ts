import type { ArtifactsSurface } from '../driver/artifacts.js';
import { extractArtifactTokens, objOf, scanTranscriptLines, stringOfTextParts } from '../shared/transcript-artifacts.js';

function commandText(command: unknown): string {
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.filter((v): v is string => typeof v === 'string').join(' ');
  return '';
}

export const CODEX_ARTIFACTS: ArtifactsSurface = {
  async sessionArtifacts({ transcriptPath, offset, tail, extensions }) {
    return scanTranscriptLines(transcriptPath, { offset, tail, extensions }, (line, out) => {
      if (
        !line.includes('"FileChange"') &&
        !line.includes('"CommandExecution"') &&
        !line.includes('"AgentMessage"') &&
        !line.includes('"exec_command_end"') &&
        !line.includes('"patch_apply_end"') &&
        !line.includes('"function_call"') &&
        !line.includes('"function_call_output"')
      ) {
        return;
      }
      let entry: { type?: unknown; timestamp?: unknown; payload?: unknown };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        return;
      }
      const at = typeof entry.timestamp === 'string' ? entry.timestamp : null;
      const payload = objOf(entry.payload);
      const emitTokens = (
        text: string,
        kind: 'command' | 'mention',
        toolName?: string,
      ): void => {
        for (const token of extractArtifactTokens(text, extensions)) {
          out.push({ path: token.path, at, kind, ...(toolName ? { toolName } : {}), snippet: token.snippet });
        }
      };
      const emitWrite = (changes: unknown): void => {
        const map = objOf(changes);
        for (const path of Object.keys(map)) {
          out.push({ path, at, kind: 'write', toolName: 'apply_patch', snippet: `apply_patch ${path}`.slice(0, 220) });
        }
      };
      if (entry.type === 'event_msg' && payload.type === 'item_completed') {
        const item = objOf(payload.item);
        if (item.type === 'FileChange') {
          emitWrite(item.changes);
          return;
        }
        if (item.type === 'CommandExecution') {
          const cmd = commandText(item.command);
          emitTokens(cmd, 'command', 'exec_command');
          for (const key of ['aggregated_output', 'output', 'formatted_output']) {
            if (typeof item[key] === 'string') emitTokens(item[key] as string, 'command', 'exec_command');
          }
          return;
        }
        if (item.type === 'AgentMessage') {
          emitTokens(stringOfTextParts(item.content), 'mention');
          return;
        }
        if (item.type === 'McpToolCall') {
          const text = `${JSON.stringify(item.arguments ?? '')}\n${JSON.stringify(item.result ?? '')}`;
          emitTokens(text, 'mention', typeof item.name === 'string' ? item.name : 'mcp');
          return;
        }
      }
      if (payload.type === 'exec_command_end') {
        emitTokens(commandText(payload.command), 'command', 'exec_command');
        for (const key of ['aggregated_output', 'output', 'formatted_output']) {
          if (typeof payload[key] === 'string') emitTokens(payload[key] as string, 'command', 'exec_command');
        }
        return;
      }
      if (payload.type === 'patch_apply_end') {
        emitWrite(payload.changes);
        return;
      }
      if (payload.type === 'agent_message' && typeof payload.message === 'string') {
        emitTokens(payload.message, 'mention');
        return;
      }
      if (entry.type === 'response_item') {
        if (payload.type === 'function_call') {
          const args = typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments ?? '');
          emitTokens(args, payload.name === 'exec_command' ? 'command' : 'mention', typeof payload.name === 'string' ? payload.name : undefined);
        } else if (payload.type === 'function_call_output' && typeof payload.output === 'string') {
          emitTokens(payload.output, 'mention');
        }
      }
    });
  },
};
