import { describe, expect, it } from 'vitest';
import { createBootTree } from '../boot-tree.js';

describe('createBootTree', () => {
  it('prints nested lifecycle nodes, timings and captured logs, then restores console', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
    const mockedLog = console.log;
    console.error = (...args: unknown[]) => err.push(args.map(String).join(' '));
    try {
      const tree = createBootTree('weave');
      const prepare = tree.scope('prepare', '启动前准备');
      prepare.section('openDatabase', '打开数据库').end();
      await prepare.node('resolvePort', '解析监听端口', () => {
        console.log('[weave] port resolved');
      });
      prepare.end();
      await tree.node('boom', '失败节点', () => {
        throw new Error('nope');
      }).catch(() => {});
      tree.finish('ready', '就绪');

      expect(out[0]).toBe('[weave]: --start: 开始');
      expect(out).toContain('[weave]:  |-prepare: 启动前准备');
      expect(out.some((l) => /^\[weave\]:    \|-openDatabase: 打开数据库 \+\d+ms 累计\d+\.\ds$/.test(l))).toBe(true);
      expect(out.some((l) => /^\[weave\]:    \|-resolvePort: 解析监听端口 \+\d+ms 累计\d+\.\ds$/.test(l))).toBe(true);
      expect(out.some((l) => /^\[weave\]:  \|-prepare: 启动前准备 \+\d+ms 累计\d+\.\ds$/.test(l))).toBe(true);
      expect(out).toContain('[weave-log]: port resolved');
      expect(console.log).toBe(mockedLog);
      expect(out.some((l) => /^\[weave\]:  \|-boom: 失败节点 !failed \+\d+ms 累计\d+\.\ds$/.test(l))).toBe(true);
      expect(out.some((l) => /^\[weave\]: --ready: 就绪 \+\d+ms 累计\d+\.\ds$/.test(l))).toBe(true);
      expect(err).toEqual([]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
    }
  });
});
