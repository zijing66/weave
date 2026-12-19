import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  readIncremental,
  readNewLines,
  readNewLinesEach,
  readTail,
  transcriptSize,
  type IncrementalState,
  type LineCursor,
} from '../transcript-cursor.js';

const dirs: string[] = [];
function tempFile(name = 'transcript.jsonl'): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tcursor-'));
  dirs.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('transcript-cursor 增量读', () => {
  it('只读新增字节，半行留到下一拍', () => {
    const file = tempFile();
    writeFileSync(file, '{"a":1}\n{"a":');
    const cur: LineCursor = { offset: 0 };
    const first: string[] = [];
    expect(readNewLinesEach(file, cur, transcriptSize(file)!, (l) => first.push(l))).toBe(true);
    expect(first).toEqual(['{"a":1}']);
    expect(cur.offset).toBe(8);

    appendFileSync(file, '2}\n');
    const second: string[] = [];
    expect(readNewLinesEach(file, cur, transcriptSize(file)!, (l) => second.push(l))).toBe(true);
    expect(second).toEqual(['{"a":2}']);
    expect(cur.offset).toBe(transcriptSize(file));
  });

  it('末尾无换行的完整行消费后，补上的换行不产生空行', () => {
    const file = tempFile();
    writeFileSync(file, '{"a":1}\n{"a":2}');
    const cur: LineCursor = { offset: 0 };
    const lines: string[] = [];
    readNewLinesEach(file, cur, transcriptSize(file)!, (l) => lines.push(l));
    expect(lines).toEqual(['{"a":1}', '{"a":2}']);

    appendFileSync(file, '\n{"a":3}\n');
    readNewLinesEach(file, cur, transcriptSize(file)!, (l) => lines.push(l));
    expect(lines).toEqual(['{"a":1}', '{"a":2}', '{"a":3}']);
  });

  it('文件截断后从头重读', () => {
    const file = tempFile();
    writeFileSync(file, '{"a":1}\n{"a":2}\n');
    const cur: LineCursor = { offset: 0 };
    readNewLinesEach(file, cur, transcriptSize(file)!, () => {});
    writeFileSync(file, '{"a":3}\n');
    const lines: string[] = [];
    readNewLinesEach(file, cur, transcriptSize(file)!, (l) => lines.push(l));
    expect(lines).toEqual(['{"a":3}']);
  });

  it('文件被替换后重新长到更大：指纹不符则重置状态', () => {
    const file = tempFile();
    writeFileSync(file, '{"a":1}\n{"a":2}\n');
    const states = new Map<string, IncrementalState<string[]>>();
    const read = (): string[] | null =>
      readIncremental(
        file,
        states,
        () => [],
        (out, line) => out.push(line),
      );
    expect(read()).toEqual(['{"a":1}', '{"a":2}']);
    // 同大小替换 + 追加：size 不小于旧 offset，但内容已换
    writeFileSync(file, '{"b":1}\n{"b":2}\n{"b":3}\n');
    expect(read()).toEqual(['{"b":1}', '{"b":2}', '{"b":3}']);
  });

  it('readIncremental 追加只回调新行，文件消失返回 null 并清状态', () => {
    const file = tempFile();
    writeFileSync(file, '{"a":1}\n');
    const states = new Map<string, IncrementalState<string[]>>();
    const seen: string[] = [];
    const read = (): string[] | null =>
      readIncremental(
        file,
        states,
        () => [],
        (out, line) => {
          seen.push(line);
          out.push(line);
        },
      );
    expect(read()).toEqual(['{"a":1}']);
    appendFileSync(file, '{"a":2}\n');
    expect(read()).toEqual(['{"a":1}', '{"a":2}']);
    expect(seen).toEqual(['{"a":1}', '{"a":2}']);
    rmSync(file);
    expect(read()).toBeNull();
    expect(states.size).toBe(0);
  });

  it('onLine 抛错时 readIncremental 返回 null 且不缓存半截状态', () => {
    const file = tempFile();
    writeFileSync(file, '{"a":1}\n{"a":2}\n');
    const states = new Map<string, IncrementalState<string[]>>();
    expect(
      readIncremental(
        file,
        states,
        () => [],
        () => {
          throw new Error('bad line');
        },
      ),
    ).toBeNull();
    expect(states.size).toBe(0);
    expect(
      readIncremental(
        file,
        states,
        () => [],
        (out, line) => out.push(line),
      ),
    ).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('readNewLines / readTail 读不到时返回 null', () => {
    const file = tempFile();
    const cur: LineCursor = { offset: 0 };
    expect(readNewLines(file, cur, 10)).toBeNull();
    expect(readTail(file, 16)).toBeNull();
    writeFileSync(file, '{"a":1}\n');
    expect(readTail(file, 64)).toBe('{"a":1}\n');
  });
});
