import { appendFileSync, mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntimeRegistry } from '@weavecode/harness';
import { openDatabase } from '../../db/db.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../settings.js';
import { TranscriptStoreService } from '../transcript-store.js';

const dirs: string[] = [];
let settingsDb: ReturnType<typeof openDatabase>;
beforeEach(async () => {
  settingsDb = openDatabase(':memory:');
  setDaemonSettingsDb(settingsDb);
  await writeDaemonSettings({
    terminal: { preset: 'auto', customCommand: '' },
    locale: 'zh-CN',
    hooks: { enabled: true },
    events: { retentionDays: 36500 },
  });
});
afterEach(() => {
  setDaemonSettingsDb(null);
  settingsDb.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempTranscript(lines: unknown[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'weave-transcript-store-'));
  dirs.push(dir);
  const file = path.join(dir, 'session.jsonl');
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return file;
}

const humanPrompt = (uuid: string, at: string, promptIndex: number, text: string) => ({
  type: 'user',
  uuid,
  timestamp: at,
  turnOrigin: 'human',
  turnPosition: { promptIndex, turnIndex: 0 },
  message: { content: text },
});

const assistantText = (uuid: string, at: string, text: string) => ({
  type: 'assistant',
  uuid,
  timestamp: at,
  message: { content: [{ type: 'text', text }] },
});

describe('TranscriptStoreService', () => {
  it('serves derived surfaces from the versioned store and updates incrementally', async () => {
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer one'),
      {
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          content: [{ type: 'tool_use', id: 'call1', name: 'mcp__srv__tool', input: { x: 1 } }],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: { content: [{ type: 'tool_result', tool_use_id: 'call1', content: 'ok' }] },
      },
      {
        type: 'user',
        uuid: 'u3',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { content: '<command-name>/model</command-name><command-args>sonnet</command-args>' },
      },
      {
        type: 'user',
        uuid: 'u4',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { content: '<local-command-stdout>done</local-command-stdout>' },
      },
      {
        type: 'user',
        uuid: 'u5',
        timestamp: '2026-01-01T00:00:06.000Z',
        turnOrigin: 'scheduled',
        promptId: 'pid1',
        message: { content: 'scheduled' },
      },
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      const narration = await service.narration('s1', 'claude', file);
      expect(narration?.map((n) => n.text)).toEqual(['answer one']);
      expect(narration?.[0]).toMatchObject({ promptIndex: 1, turnIndex: 0 });

      expect(await service.rewindPoints('s1', 'claude', file)).toMatchObject([
        { index: 0, text: 'one', turnId: 'p1' },
      ]);
      expect(await service.rewinds('s1', 'claude', file)).toEqual([]);
      expect(await service.commands('s1', 'claude', file)).toEqual([
        { name: 'model', args: 'sonnet', at: '2026-01-01T00:00:04.000Z', output: 'done' },
      ]);
      expect(await service.widgets('s1', 'claude', file)).toMatchObject([
        { callId: 'call1', toolKey: 'mcp__srv__tool', server: 'srv', tool: 'tool', status: 'ok', output: 'ok' },
      ]);
      expect(await service.promptOrigins('s1', 'claude', file)).toEqual([
        { promptId: 'pid1', origin: 'scheduled', promptDigest: expect.any(String) },
      ]);

      appendFileSync(
        file,
        [
          humanPrompt('p2', '2026-01-01T00:00:07.000Z', 2, 'two'),
          assistantText('a3', '2026-01-01T00:00:08.000Z', 'answer two'),
          humanPrompt('p3', '2026-01-01T00:00:09.000Z', 1, 'again'),
          assistantText('a4', '2026-01-01T00:00:10.000Z', 'answer again'),
        ]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(''),
      );
      const after = await service.narration('s1', 'claude', file);
      expect(after?.map((n) => n.text)).toEqual(['answer again']);
      expect(await service.rewindPoints('s1', 'claude', file)).toMatchObject([
        { index: 0, text: 'again', turnId: 'p3' },
      ]);
      expect(await service.rewinds('s1', 'claude', file)).toMatchObject([
        { at: '2026-01-01T00:00:09.000Z', boundaryAt: '2026-01-01T00:00:00.000Z' },
      ]);
    } finally {
      service.close();
    }
  });

  it('serves widget only when the result carried ui resourceUri', async () => {
    const file = tempTranscript([
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: {
          content: [
            { type: 'tool_use', id: 'c1', name: 'mcp__srv__with_ui', input: {} },
            { type: 'tool_use', id: 'c2', name: 'mcp__srv__no_ui', input: {} },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        mcpMeta: { _meta: { ui: { resourceUri: 'ui://srv/panel.html' } }, structuredContent: {} },
        message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      },
      {
        type: 'user',
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:02.000Z',
        mcpMeta: { structuredContent: {} },
        message: { content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'ok' }] },
      },
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      const rows = await service.widgets('s1', 'claude', file);
      expect(rows?.find((r) => r.callId === 'c1')?.widget).toMatchObject({
        resourceUri: 'ui://srv/panel.html',
      });
      expect(rows?.find((r) => r.callId === 'c2')?.widget).toBeNull();
    } finally {
      service.close();
    }
  });

  it('serves the latest recap and drops it after a rewind', async () => {
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer one'),
      {
        type: 'system',
        subtype: 'away_summary',
        uuid: 'r1',
        timestamp: '2026-01-01T00:00:01.500Z',
        content: '第一条 (turn off recaps in /config)',
      },
      humanPrompt('p2', '2026-01-01T00:00:02.000Z', 2, 'two'),
      assistantText('a2', '2026-01-01T00:00:03.000Z', 'answer two'),
      {
        type: 'system',
        subtype: 'away_summary',
        uuid: 'r2',
        timestamp: '2026-01-01T00:00:03.500Z',
        content: '第二条 (turn off recaps in /config)',
      },
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      expect(await service.recap('s1', 'claude', file)).toEqual({
        at: '2026-01-01T00:00:03.500Z',
        text: '第二条',
        uuid: 'r2',
      });
      appendFileSync(
        file,
        `${JSON.stringify(humanPrompt('p3', '2026-01-01T00:00:04.000Z', 1, 'again'))}
`,
      );
      expect(await service.recap('s1', 'claude', file)).toBeNull();
    } finally {
      service.close();
    }
  });

  it('deletes a scope and prunes orphan scopes', async () => {
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer one'),
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      await service.narration('s1', 'claude', file);
      expect(service.stats().sources).toBe(1);
      service.deleteScope('s1');
      expect(service.stats().sources).toBe(0);

      await service.narration('s2', 'claude', file);
      expect(service.pruneOrphans(new Set(['other']))).toBe(1);
      expect(service.stats().sources).toBe(0);
    } finally {
      service.close();
    }
  });

  it('prunes expired facts by events.retentionDays while keeping the cursor', async () => {
    const file = tempTranscript([
      humanPrompt('p1', '2020-01-01T00:00:00.000Z', 1, 'old'),
      assistantText('a1', '2020-01-01T00:00:01.000Z', 'old answer'),
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      expect((await service.narration('s1', 'claude', file))?.map((n) => n.text)).toEqual([
        'old answer',
      ]);
      await writeDaemonSettings({
        terminal: { preset: 'auto', customCommand: '' },
        locale: 'zh-CN',
        hooks: { enabled: true },
        events: { retentionDays: 7 },
      });
      service.resetPrune();
      expect(service.pruneExpired()).toBeGreaterThan(0);
      expect(await service.narration('s1', 'claude', file)).toEqual([]);

      appendFileSync(
        file,
        `${JSON.stringify(humanPrompt('p2', new Date().toISOString(), 2, 'new'))}\n` +
          `${JSON.stringify(assistantText('a2', new Date().toISOString(), 'new answer'))}\n`,
      );
      expect((await service.narration('s1', 'claude', file))?.map((n) => n.text)).toEqual([
        'new answer',
      ]);
    } finally {
      service.close();
    }
  });

  it('returns prompt origins without blocking on cold ingestion when wait=false', async () => {
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      {
        type: 'user',
        uuid: 'u5',
        timestamp: '2026-01-01T00:00:06.000Z',
        turnOrigin: 'scheduled',
        promptId: 'pid1',
        message: { content: 'scheduled' },
      },
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      expect(await service.promptOrigins('s1', 'claude', file, { wait: false })).toBeNull();
      expect(await service.promptOrigins('s1', 'claude', file)).toEqual([
        { promptId: 'pid1', origin: 'scheduled', promptDigest: expect.any(String) },
      ]);
      expect(await service.promptOrigins('s1', 'claude', file, { wait: false })).toEqual([
        { promptId: 'pid1', origin: 'scheduled', promptDigest: expect.any(String) },
      ]);
    } finally {
      service.close();
    }
  });

  it('returns command executions without blocking on cold ingestion when wait=false', async () => {
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      {
        type: 'user',
        uuid: 'u3',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { content: '<command-name>/model</command-name><command-args>sonnet</command-args>' },
      },
      {
        type: 'user',
        uuid: 'u4',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { content: '<local-command-stdout>done</local-command-stdout>' },
      },
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      expect(await service.commands('s1', 'claude', file, { wait: false })).toBeNull();
      expect(await service.commands('s1', 'claude', file)).toEqual([
        { name: 'model', args: 'sonnet', at: '2026-01-01T00:00:04.000Z', output: 'done' },
      ]);
      expect(await service.commands('s1', 'claude', file, { wait: false })).toEqual([
        { name: 'model', args: 'sonnet', at: '2026-01-01T00:00:04.000Z', output: 'done' },
      ]);
    } finally {
      service.close();
    }
  });

  it('treats an unchanged legacy source with null mtime as fresh and backfills mtime', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'weave-transcript-mtime-'));
    dirs.push(workDir);
    const dbPath = path.join(workDir, 'transcript-store.sqlite');
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      {
        type: 'user',
        uuid: 'u3',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { content: '<command-name>/model</command-name><command-args>sonnet</command-args>' },
      },
      {
        type: 'user',
        uuid: 'u4',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { content: '<local-command-stdout>done</local-command-stdout>' },
      },
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath,
      ingestWorker: false,
    });
    try {
      await service.commands('s1', 'claude', file);
      const raw = new DatabaseSync(dbPath);
      raw.prepare("update transcript_sources set source_mtime_ms = null where scope_id = 's1'").run();
      raw.close();
      expect(await service.commands('s1', 'claude', file, { wait: false })).toEqual([
        { name: 'model', args: 'sonnet', at: '2026-01-01T00:00:04.000Z', output: 'done' },
      ]);
      await service.narration('s1', 'claude', file);
      const check = new DatabaseSync(dbPath, { readOnly: true });
      const row = check
        .prepare("select source_mtime_ms from transcript_sources where scope_id = 's1'")
        .get() as { source_mtime_ms: number | null };
      check.close();
      expect(row.source_mtime_ms).toBe(statSync(file).mtimeMs);
    } finally {
      await service.close();
    }
  });

  it('returns null when no projector exists for the harness', async () => {
    const file = tempTranscript([]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath: ':memory:',
    });
    try {
      expect(await service.narration('s1', 'codex', file)).toBeNull();
    } finally {
      service.close();
    }
  });

  it('runs file-backed ingestion and cleanup through the single writer worker', async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'weave-transcript-worker-'));
    dirs.push(workDir);
    const dbPath = path.join(workDir, 'transcript-store.sqlite');
    const file = tempTranscript([
      humanPrompt('p1', '2026-01-01T00:00:00.000Z', 1, 'one'),
      assistantText('a1', '2026-01-01T00:00:01.000Z', 'answer one'),
    ]);
    const service = new TranscriptStoreService({
      harnesses: createRuntimeRegistry(),
      dbPath,
    });
    try {
      const [narration, points, commands] = await Promise.all([
        service.narration('s1', 'claude', file),
        service.rewindPoints('s1', 'claude', file),
        service.commands('s1', 'claude', file),
      ]);
      expect(narration?.map((n) => n.text)).toEqual(['answer one']);
      expect(points).toMatchObject([{ index: 0, text: 'one', turnId: 'p1' }]);
      expect(commands).toEqual([]);

      appendFileSync(
        file,
        `${JSON.stringify(humanPrompt('p2', '2026-01-01T00:00:02.000Z', 2, 'two'))}
` +
          `${JSON.stringify(assistantText('a2', '2026-01-01T00:00:03.000Z', 'answer two'))}
`,
      );
      expect((await service.narration('s1', 'claude', file))?.map((n) => n.text)).toEqual([
        'answer one',
        'answer two',
      ]);
      const latestPage = await service.narrationPage('s1', 'claude', file, { limit: 1 });
      expect(latestPage.narration?.map((n) => n.text)).toEqual(['answer two']);
      expect(latestPage.hasMore).toBe(true);
      expect(latestPage.generation).toBe(1);
      expect(latestPage.nextBeforeSeq).toEqual(expect.any(Number));
      const olderPage = await service.narrationPage('s1', 'claude', file, {
        limit: 1,
        beforeSeq: latestPage.nextBeforeSeq!,
        generation: latestPage.generation!,
      });
      expect(olderPage.narration?.map((n) => n.text)).toEqual(['answer one']);
      expect(olderPage.hasMore).toBe(false);
      expect(olderPage.reset).toBe(false);
      const resetPage = await service.narrationPage('s1', 'claude', file, {
        limit: 1,
        generation: 99,
      });
      expect(resetPage.reset).toBe(true);
      expect(resetPage.narration?.map((n) => n.text)).toEqual(['answer two']);

      service.deleteScope('s1');
      for (let i = 0; i < 100 && service.stats().sources > 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(service.stats().sources).toBe(0);
      expect((await service.narration('s1', 'claude', file))?.map((n) => n.text)).toEqual([
        'answer one',
        'answer two',
      ]);
    } finally {
      await service.close();
    }
  });
});

