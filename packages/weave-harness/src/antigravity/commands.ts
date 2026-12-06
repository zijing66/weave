import { readdir, readFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import path from 'node:path';
import type { CommandsSurface, HarnessCommand } from '../driver.js';
import { agyHome } from './home.js';

/**
 * Antigravity 的命令候选：内建命令快照 + skill。
 *
 * - **内建命令**：TUI 的斜杠命令没有目录可扫 ⇒ 版本快照表（changelog 1.5.20–1.5.23
 *   取证；升级后按 `agy changelog` 复核）。语言服务有 `ListSlashCommands` RPC
 *   （`/exa.language_server_pb.LanguageServerService/*`）但被 CSRF 闸锁住——
 *   token 经 stdin 由孵化父进程喂给语言服务（`readHostTokensFromReader`），
 *   第三方拿不到，v1 不走。
 * - **skill**：agy 的 skill 即斜杠命令（`/<skill-name>` 触发，SKILL.md 自述与
 *   changelog 1.5.22 双证）——触发符就是 `/`，与内建同表。官方启用态 RPC 同受
 *   CSRF 闸限，退回目录扫描（builtin + 用户 + 项目 `.agents/skills`）。
 *
 * 返显**不支持**：transcript 只见 USER_INPUT/PLANNER_RESPONSE，斜杠命令在
 * USER_INPUT 信封里与普通输入同形（未实测出可区分文法），`executions` 恒 null。
 */

/** 内建命令快照（agy 1.5.23 changelog 取证；升级后复核）。 */
const BUILTINS: readonly HarnessCommand[] = [
  { name: 'help', description: 'Show all slash commands', source: 'builtin' },
  { name: 'model', description: 'Switch the conversation model', source: 'builtin' },
  { name: 'effort', description: 'Reasoning effort for the session (low|medium|high|xhigh|max)', source: 'builtin' },
  { name: 'config', description: 'Open settings (color scheme, editor mode, …)', source: 'builtin' },
  { name: 'settings', description: 'Open settings', source: 'builtin' },
  { name: 'permissions', description: 'Edit permission rules', source: 'builtin' },
  { name: 'mcp', description: 'Manage MCP servers', source: 'builtin' },
  { name: 'hooks', description: 'Inspect configured hooks', source: 'builtin' },
  { name: 'skills', description: 'Browse and use skills', source: 'builtin' },
  { name: 'agents', description: 'Browse agents', source: 'builtin' },
  { name: 'swarm', description: 'Agent Swarm board', source: 'builtin' },
  { name: 'diff', description: 'Show the diff of the working tree', source: 'builtin' },
  { name: 'plan', description: 'Plan mode', source: 'builtin' },
  { name: 'btw', description: 'Side question panel', source: 'builtin' },
  { name: 'rewind', description: 'Rewind the conversation', source: 'builtin' },
  { name: 'compact', description: 'Summarize the conversation to free context', source: 'builtin' },
  { name: 'context', description: 'Show context usage', source: 'builtin' },
  { name: 'usage', description: 'Show account quota usage', source: 'builtin' },
  { name: 'quota', description: 'Show account quota', source: 'builtin' },
  { name: 'copy', description: 'Copy the last response', source: 'builtin' },
  { name: 'resume', description: 'Resume a previous conversation', source: 'builtin' },
  { name: 'clear', description: 'Clear the conversation', source: 'builtin' },
  { name: 'tasks', description: 'Background tasks tray', source: 'builtin' },
  { name: 'thinking', description: 'Toggle thinking visibility', source: 'builtin' },
  { name: 'keybindings', description: 'Edit keybindings', source: 'builtin' },
  { name: 'changelog', description: 'Show changelog and release notes', source: 'builtin' },
  { name: 'remote-control', description: 'Remote control connection', source: 'builtin' },
  { name: 'browser', description: 'Browser panel', source: 'builtin' },
  { name: 'codesearch', description: 'Code search', source: 'builtin' },
  { name: 'login', description: 'Sign in', source: 'builtin' },
  { name: 'logout', description: 'Sign out of your account', source: 'builtin' },
  { name: 'statusline', description: 'Configure the status line', source: 'builtin' },
];

/** frontmatter 的 `description:`（没有就取第一行正文，与 codex 同法）。 */
function describeMarkdown(text: string): string {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const desc = /^description:\s*(.+)$/m.exec(head)?.[1]?.trim().replace(/^["']|["']$/g, '');
  if (desc) return desc;
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  return body.split('\n').find((l) => l.trim() !== '' && !l.startsWith('#'))?.trim() ?? '';
}

/** 目录下的 SKILL.md → 命令（目录名即 `/name`；agy 的 skill 走 `/` 不走 `$`）。 */
async function readSkills(root: string): Promise<HarnessCommand[]> {
  const out: HarnessCommand[] = [];
  let dirs;
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, 'SKILL.md');
    const description = describeMarkdown(await readFile(file, 'utf8').catch(() => ''));
    if (!description) continue;
    out.push({ name: entry.name, description, source: 'skill' });
  }
  return out;
}

export const ANTIGRAVITY_COMMANDS: CommandsSurface = {
  harness: 'antigravity',
  // `!` bash 模式只在 --remote-agent 会话（1.5.23 changelog），本地 TUI 没有。
  inputModes: [{ kind: 'slash', sigil: '/', named: true }],
  async list({ projectPath, homedir = osHomedir() }) {
    const seen = new Set<string>();
    const out: HarnessCommand[] = [];
    for (const row of [
      ...BUILTINS,
      ...(await readSkills(path.join(agyHome(homedir), 'builtin', 'skills'))),
      ...(await readSkills(path.join(agyHome(homedir), 'skills'))),
      ...(await readSkills(path.join(projectPath, '.agents', 'skills'))),
    ]) {
      if (seen.has(row.name)) continue;
      seen.add(row.name);
      out.push(row);
    }
    return out;
  },
  async executions() {
    return null;
  },
};
