/**
 * liveness 面
 */

import type { Harness } from '@weavecode/core';

/**
 * 会话存活面：答「这个 harness 的会话进程还活着吗」。判据是 harness 专属知识
 * （claude = `~/.claude/sessions/<pid>.json` 注册表 + kill 0；codex = thread-writer-locks
 * 独占锁），server 不自拼。探测是异步批量（codex 的锁探针要 spawn PowerShell），
 * 消费方要同步 map——由装配层缓存（见 server 的 liveness 装配助手）。
 */
export interface LivenessSurface {
  readonly harness: Harness;
  /**
   * 批量探测给定会话的存活。只输出**判得动**的条目（判不动的会话不进 map，
   * 上游把「查不到」当未知，不许误判死）；`ids` 缺省 = 全量。
   */
  alive(ids?: readonly string[]): Promise<Map<string, boolean>>;
  /**
   * 同步快照（可选）：探测零 spawn 的面（claude = 注册表 + kill 0）直接现算，
   * 合并装配按此逐拍取新鲜值；未声明 = 探测有开销（codex 锁探针 spawn），
   * 由装配层缓存（周期刷新）。
   */
  aliveSync?(ids?: readonly string[]): Map<string, boolean>;
  /**
   * 同一会话的活实例清单（可选）：Web 终端 PTY 与外部终端 `--resume` 会同时打开
   * 同一会话，两个进程写同一份转录——消费方据此告警与防双开。只输出**真活着**
   * 的 pid，**按起进程时刻升序（先来在前）**——防双开闸的新实例挤掉旧实例按
   * 此序取最老者；缺时间戳的实例排最前。未声明 = 本 harness 没有「同会话多
   * 实例」这个概念（不判）。
   */
  instances?(ids?: readonly string[]): Map<string, number[]>;
  /**
   * 从 hook 旁路上报的 env 提取该会话自己的进程 pid（claude = `CLAUDE_PID`）；
   * 缺省 = 该 harness 无此概念（认不出 = null，调用方一律不下手）。
   */
  pidOfEnv?(env: Readonly<Record<string, string>>): number | null;
}
