import { describe, it, expect, beforeAll } from 'vitest';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { AgyLogSource } from '../rollout.js';
import { agyHome } from '../home.js';

describe('AgyLogSource 存量游标 cwd 回算', () => {
  const home = join(tmpdir(), `agy-rollout-${randomUUID().slice(0, 8)}`);
  const sessionId = randomUUID();
  const brainDir = join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  const projectDir = join(home, 'proj');
  const stateDir = join(home, 'state');
  const posixProject = projectDir.split(String.fromCharCode(92)).join('/');

  beforeAll(() => {
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(convDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    process.env.AGY_HOME = home;
    // 会话库：file:/// 段埋在 >128KB 深处（复现存量库 blob 位置随库而变）
    const pad = 'x'.repeat(160 * 1024);
    writeFileSync(join(convDir, `${sessionId}.db`), `${pad}\0file:///${posixProject}j\0`);
    // transcript 一行 USER_INPUT
    writeFileSync(
      join(brainDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }) + '\n',
    );
    // 刚写过（FRESH 窗内 → 从 0 读）
    const now = new Date();
    utimesSync(join(brainDir, 'transcript.jsonl'), now, now);
  });

  it('存量 cwd:null 条目重算成功后照常采行（不再永久沉默）', async () => {
    const source = new AgyLogSource();
    // 第一拍：旧版行为模拟——先把游标写成 cwd:null（已推进到文件尾）
    const cursorFile = join(stateDir, 'cursors.json');
    const transcriptPath = join(brainDir, 'transcript.jsonl');
    writeFileSync(cursorFile, JSON.stringify({ files: { [transcriptPath]: { offset: 999, cwd: null } } }));
    // 第二拍：重算 cwd 命中 → offset 已在文件尾（按真实大小），无新行可采（只补账不重采）
    const size = require('node:fs').statSync(join(brainDir, 'transcript.jsonl')).size;
    writeFileSync(cursorFile, JSON.stringify({ files: { [transcriptPath]: { offset: size, cwd: null } } }));
    const r1 = await source.poll({ stateDir, cwdWhitelist: [projectDir] });
    expect(r1).toHaveLength(0);
    const after = JSON.parse(readCursor(cursorFile));
    expect(after.files[transcriptPath].cwd).toBe(posixProject);
    // 追加新行 → 下一拍正常采出（白名单已中）
    writeFileSync(
      join(brainDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nagain\n</USER_REQUEST>' }) + '\n',
      { flag: 'a' },
    );
    const now = new Date();
    utimesSync(join(brainDir, 'transcript.jsonl'), now, now);
    const r2 = await source.poll({ stateDir, cwdWhitelist: [projectDir] });
    expect(r2.length).toBe(1);
    expect(r2[0]!.report.eventType).toBe('UserPromptSubmit');
  });
});

function readCursor(file: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('node:fs').readFileSync(file, 'utf8');
}
