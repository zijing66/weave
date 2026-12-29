import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_ARTIFACTS } from '../claude/artifacts.js';
import { CODEX_ARTIFACTS } from '../codex/artifacts.js';
import { ANTIGRAVITY_ARTIFACTS } from '../antigravity/artifacts.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(lines: unknown[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'weave-artifacts-'));
  dirs.push(dir);
  const file = path.join(dir, 'transcript.jsonl');
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

describe('transcript output artifacts extraction', () => {
  it('claude 提取写入工具、Bash 命令与输出/回复中的路径，并按 offset 增量', async () => {
    const transcriptPath = fixture([
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { content: [{ type: 'text', text: '输入 /work/input.pdf' }] } },
      {
        type: 'assistant',
        timestamp: '2026-01-01T00:00:01Z',
        message: {
          content: [
            { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/work/out/report.md', content: '# hi' } },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'python gen.py --out D:\\out\\spec.docx --log=E:\\logs\\run.pdf' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-01-01T00:00:02Z',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't2', content: 'Saved to /tmp/export.pdf' },
            { type: 'text', text: '完成 /tmp/final.md' },
          ],
        },
      },
    ]);
    const first = await CLAUDE_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      offset: 0,
      extensions: ['md', 'docx', 'pdf'],
    });
    expect(first?.candidates.some((c) => c.path === '/work/out/report.md' && c.kind === 'write')).toBe(true);
    expect(first?.candidates.some((c) => c.path === 'D:\\out\\spec.docx' && c.kind === 'command')).toBe(true);
    expect(first?.candidates.some((c) => c.path === 'E:\\logs\\run.pdf' && c.kind === 'command')).toBe(true);
    expect(first?.candidates.some((c) => c.path === '/tmp/export.pdf' && c.kind === 'command')).toBe(true);
    expect(first?.candidates.some((c) => c.path === '/tmp/final.md')).toBe(true);
    expect(first?.candidates.some((c) => c.path === '/work/input.pdf' && c.kind === 'mention')).toBe(true);
    const second = await CLAUDE_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      offset: first!.nextOffset,
      ...(first!.nextTail ? { tail: first!.nextTail } : {}),
      extensions: ['md', 'docx', 'pdf'],
    });
    expect(second?.candidates).toEqual([]);
  });

  it('codex 提取 FileChange 写入与命令/回复路径', async () => {
    const transcriptPath = fixture([
      {
        type: 'event_msg',
        timestamp: '2026-01-01T00:00:01Z',
        payload: { type: 'item_completed', item: { type: 'FileChange', changes: { '/p/out.md': { type: 'add' } } } },
      },
      {
        type: 'event_msg',
        timestamp: '2026-01-01T00:00:02Z',
        payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['pandoc', 'a.md', '-o', '/p/out.pdf'], aggregated_output: 'wrote /p/out.docx' } },
      },
      {
        type: 'event_msg',
        timestamp: '2026-01-01T00:00:03Z',
        payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'OutputText', text: '见 /p/note.md' }] } },
      },
    ]);
    const result = await CODEX_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      offset: 0,
      extensions: ['md', 'docx', 'pdf'],
    });
    expect(result?.candidates.some((c) => c.path === '/p/out.md' && c.kind === 'write')).toBe(true);
    expect(result?.candidates.some((c) => c.path === '/p/out.pdf' && c.kind === 'command')).toBe(true);
    expect(result?.candidates.some((c) => c.path === '/p/out.docx')).toBe(true);
    expect(result?.candidates.some((c) => c.path === '/p/note.md' && c.kind === 'mention')).toBe(true);
  });

  it('antigravity 提取 PLANNER_RESPONSE 工具参数与正文路径', async () => {
    const transcriptPath = fixture([
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-01-01T00:00:01Z',
        content: '已生成 /tmp/result.pdf',
        tool_calls: [
          { name: 'write_file', args: JSON.stringify({ file_path: '/tmp/gen.docx' }) },
          { name: 'run_command', args: { command: 'cp a.md /tmp/copied.md' } },
        ],
      },
    ]);
    const result = await ANTIGRAVITY_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      offset: 0,
      extensions: ['md', 'docx', 'pdf'],
    });
    expect(result?.candidates.some((c) => c.path === '/tmp/gen.docx' && c.kind === 'write')).toBe(true);
    expect(result?.candidates.some((c) => c.path === '/tmp/copied.md' && c.kind === 'command')).toBe(true);
    expect(result?.candidates.some((c) => c.path === '/tmp/result.pdf' && c.kind === 'mention')).toBe(true);
  });

  it('超长 token 线性扫描不回溯，后续路径仍能提取', async () => {
    const noisy = 'a'.repeat(120_000);
    const transcriptPath = fixture([
      {
        type: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        message: { content: [{ type: 'text', text: `${noisy} 完成 /tmp/after.md` }] },
      },
    ]);
    const started = Date.now();
    const result = await CLAUDE_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      offset: 0,
      extensions: ['md', 'docx', 'pdf'],
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result?.candidates.some((c) => c.path === '/tmp/after.md')).toBe(true);
  });

  it('无水位时以当前文件尾为水位，只扫之后新增的行', async () => {
    const transcriptPath = fixture([
      {
        type: 'assistant',
        timestamp: '2026-01-01T00:00:00Z',
        message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/tmp/old.md' } }] },
      },
    ]);
    const first = await CLAUDE_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      extensions: ['md'],
    });
    expect(first?.candidates).toEqual([]);
    expect(first?.nextOffset).toBeGreaterThan(0);
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:01Z',
        message: { content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: '/tmp/new.md' } }] },
      }) + '\n',
      { flag: 'a' },
    );
    const second = await CLAUDE_ARTIFACTS.sessionArtifacts({
      sessionId: 's',
      transcriptPath,
      offset: first!.nextOffset,
      ...(first!.nextTail ? { tail: first!.nextTail } : {}),
      extensions: ['md'],
    });
    expect(second?.candidates.map((c) => c.path)).toEqual(['/tmp/new.md']);
    expect(second?.nextOffset).toBeGreaterThan(first!.nextOffset);
  });
});
