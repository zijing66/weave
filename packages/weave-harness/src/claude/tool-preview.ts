import type { ToolPreview, ToolPreviewDiff, ToolPreviewField, ToolPreviewInput, ToolPreviewSurface } from '../driver/tool-preview.js';
import {
  clipPreviewText,
  firstPreviewLine,
  flatPreview,
  genericToolPreview,
  previewOpenHint,
  previewRecord,
  previewScalar,
  toolResultTextOf,
} from '../shared/tool-preview.js';

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function diffOf(
  toolName: string,
  input: Record<string, unknown>,
  response: Record<string, unknown> | null,
): ToolPreviewDiff | null {
  if (toolName === 'Edit' || toolName === 'MultiEdit') {
    const before = str(input.old_string);
    const after = str(input.new_string);
    if (before != null || after != null) return { before: before ?? '', after: after ?? '' };
    if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
      const edits = input.edits.map(previewRecord).filter((e): e is Record<string, unknown> => e !== null);
      const b = edits.map((e) => str(e.old_string) ?? '').filter(Boolean);
      const a = edits.map((e) => str(e.new_string) ?? '').filter(Boolean);
      if (b.length > 0 || a.length > 0) return { before: b.join('\n'), after: a.join('\n') };
    }
  }
  if (toolName === 'Write') {
    const after = str(input.content);
    if (after != null) return { before: str(response?.prepend) ?? '', after };
  }
  return null;
}

export const CLAUDE_TOOL_PREVIEW: ToolPreviewSurface = {
  toolPreviewOf(event: ToolPreviewInput): ToolPreview | null {
    const name = event.toolName;
    if (!name) return null;
    const input = previewRecord(event.toolInput);
    if (!input) return genericToolPreview(event);
    const response = previewRecord(event.toolResponse);
    const preview: ToolPreview = { name, summary: name };
    const fields: ToolPreviewField[] = [];
    let summaryArg = '';
    const addField = (label: string, value: unknown): void => {
      const s = previewScalar(value);
      if (s) fields.push({ label, value: clipPreviewText(s, 180) });
    };
    const addText = (key: 'primary' | 'secondary' | 'body', value: unknown, max = 1200): void => {
      const s = previewScalar(value);
      if (s && !preview[key]) preview[key] = clipPreviewText(s, max);
    };
    switch (name) {
      case 'Skill': {
        addText('primary', input.skill, 160);
        if (!preview.primary) addText('primary', response?.commandName, 160);
        addText('secondary', input.args);
        summaryArg = [preview.primary, preview.secondary].filter(Boolean).join(' ');
        break;
      }
      case 'Bash': {
        addText('body', input.command);
        addText('secondary', input.description);
        if (!preview.body) addText('body', input.description);
        summaryArg = preview.body ?? preview.secondary ?? '';
        break;
      }
      case 'exec_command': {
        addText('body', input.command);
        addField('cwd', input.cwd);
        summaryArg = preview.body ?? '';
        break;
      }
      case 'apply_patch': {
        const paths = Array.isArray(input.paths)
          ? input.paths.filter((v): v is string => typeof v === 'string')
          : [];
        if (paths.length > 0) addText('primary', paths.join(', '), 240);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'Read': {
        addText('primary', input.file_path ?? input.path);
        addField('offset', input.offset);
        addField('limit', input.limit);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'Edit':
      case 'MultiEdit':
      case 'Write': {
        addText('primary', input.file_path ?? input.path, 240);
        if (name !== 'Write' && input.replace_all === true) addField('replace_all', true);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'NotebookEdit': {
        addText('primary', input.notebook_path ?? input.file_path ?? input.path, 240);
        addField('edit_mode', input.edit_mode);
        addField('cell_id', input.cell_id);
        addField('cell_type', input.cell_type);
        addText('body', input.new_source, 800);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'Grep': {
        addText('primary', input.pattern, 200);
        addField('path', input.path);
        addField('glob', input.glob);
        addField('type', input.type);
        addField('output_mode', input.output_mode);
        addField('context', input['-C'] ?? input.context);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'Glob': {
        addText('primary', input.pattern, 200);
        addField('path', input.path);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'WebFetch': {
        addText('primary', input.url, 240);
        addText('secondary', input.prompt, 800);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'WebSearch': {
        addText('primary', input.query, 240);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'Agent':
      case 'Task': {
        addText('primary', input.description ?? input.subagent_type, 200);
        addField('subagent_type', input.subagent_type);
        if (input.run_in_background === true) addField('run_in_background', true);
        addText('body', input.prompt);
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'AskUserQuestion': {
        const questions = Array.isArray(input.questions)
          ? input.questions.map(previewRecord).filter((q): q is Record<string, unknown> => q !== null)
          : [];
        const first = questions[0];
        if (first) {
          const header = previewScalar(first.header);
          const question = previewScalar(first.question);
          if (header) addText('primary', header, 160);
          if (question && question !== header) {
            if (preview.primary) addText('secondary', question, 600);
            else addText('primary', firstPreviewLine(question), 160);
          }
          const options = Array.isArray(first.options)
            ? first.options
                .map(previewRecord)
                .map((o) => previewScalar(o?.label))
                .filter((v): v is string => v !== null)
            : [];
          if (options.length > 0) addField('options', clipPreviewText(options.join(' / '), 240));
          if (questions.length > 1) addField('more', `${questions.length - 1} 题`);
        }
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'ExitPlanMode': {
        const plan = previewScalar(input.plan);
        if (plan) {
          addText('primary', firstPreviewLine(plan), 200);
          addText('body', plan, 2000);
        }
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'TodoWrite': {
        const todos = Array.isArray(input.todos)
          ? input.todos.map(previewRecord).filter((t): t is Record<string, unknown> => t !== null)
          : [];
        if (todos.length > 0) {
          addText('primary', `${todos.length} 项任务`, 80);
          for (const todo of todos.slice(0, 8)) {
            const content = previewScalar(todo.content);
            if (content) {
              fields.push({
                label: previewScalar(todo.status) ?? 'todo',
                value: clipPreviewText(content, 140),
              });
            }
          }
        }
        summaryArg = preview.primary ?? '';
        break;
      }
      case 'BashOutput':
      case 'TaskOutput':
      case 'KillShell':
      case 'TaskStop': {
        addText('primary', input.task_id ?? input.shell_id ?? input.id, 120);
        summaryArg = preview.primary ?? '';
        break;
      }
      default:
        return genericToolPreview(event);
    }
    if (fields.length > 0) preview.fields = fields.slice(0, 8);
    if (summaryArg) preview.summary = flatPreview(`${name} ${summaryArg}`);
    const result = toolResultTextOf(event);
    if (result) preview.result = result;
    if (event.eventType !== 'PostToolUseFailure') {
      const diff = diffOf(name, input, response);
      if (diff) preview.diff = diff;
    }
    if (
      previewOpenHint(
        name,
        name === 'Skill' ? preview.primary : undefined,
        name === 'Bash' || name === 'exec_command' ? preview.body : undefined,
        result ?? undefined,
      )
    ) {
      preview.opensPreview = true;
    }
    return preview;
  },
};
