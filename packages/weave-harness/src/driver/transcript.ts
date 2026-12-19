import type { Harness } from '@weavecode/core';

/** 一行转录原文的字节切片（offset 区间 [start, end)）。 */
export interface TranscriptLine {
  buf: Buffer;
  start: number;
  end: number;
}

/** 投影器产出的事件（追加日志）。 */
export interface ProjectorEvent {
  seq: number;
  offset: number;
  kind: string;
  at?: string | null;
  payload?: unknown;
}

/** 投影器产出的版本化事实。 */
export interface ProjectorFact {
  kind: string;
  key: string;
  bornSeq: number;
  seq?: number;
  at?: string | null;
  payload?: unknown;
}

/** 投影器产出的退休操作（回退分支裁剪）。 */
export interface ProjectorRetire {
  kind?: string;
  key?: string;
  bornFrom?: number;
  bornTo?: number;
  atFrom?: string;
  atTo?: string;
  retiredSeq: number;
}

export interface TranscriptProjectorOutput {
  events: ProjectorEvent[];
  facts: ProjectorFact[];
  retire: ProjectorRetire[];
}

/**
 * 转录投影器：把 append-only 转录行流投影成事件 + 版本化事实。
 * 状态必须可序列化/恢复（增量摄入跨进程/重启续跑）。
 */
export interface TranscriptProjector {
  readonly seq: number;
  feed(line: TranscriptLine, out: TranscriptProjectorOutput): void;
  serialize(): unknown;
  restore?(state: unknown): void;
}

export type TranscriptProjectorFactory = () => TranscriptProjector;

/**
 * 转录投影面（非能力槽）：答「这个 harness 的转录怎么投影成通用事实」。
 * 解析文法与回退语义归 harness，存储与查询归 server。
 */
export interface TranscriptProjectorSurface {
  readonly harness: Harness;
  createProjector(): TranscriptProjector;
}
