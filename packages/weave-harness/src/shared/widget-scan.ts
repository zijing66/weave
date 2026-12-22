import type { WidgetCallRow, WidgetRef } from '../driver.js';
import { capFields } from './json-cap.js';

/**
 * widget 载体扫描的组合式模板管线：一份行流扫描骨架，各 harness 只填三张表
 * （行预筛 / 条目展开 / 结果配对）。扫描恒被动、不落库；读到一半断了不交半份。
 */

/** line 流上的候选调用（output/status 留给配对器补）。 */
export interface WidgetScanCall {
  callId: string;
  at: string | null;
  toolKey: string;
  server: string;
  tool: string;
  input: unknown;
  /** 行内已带结果（codex item_completed）时直接带入。 */
  status?: 'ok' | 'error' | null;
  output?: unknown;
  widget: WidgetRef | null;
}

export interface WidgetScanShapes {
  /** 行预筛（零 parse 快筛，edits.ts 的 line.includes 同款）。 */
  lineProbe: (line: string) => boolean;
  /** 行 → 候选调用；认不出 → null。 */
  callOf: (line: string) => WidgetScanCall | null;
  /** 结果配对：把结果行/段按 callId 并进已有条目（claude = tool_result part；
   *  codex 同行 item 已含 status/result → 不填）。 */
  resultOf?: (line: string, calls: Map<string, WidgetCallRow>) => void;
}

export interface WidgetScanner {
  feed(line: string): void;
  rows(): WidgetCallRow[];
}

/** 有状态扫描器：逐行喂入、累积候选（增量读跨拍复用同一份状态）。 */
export function createWidgetScanner(shapes: WidgetScanShapes): WidgetScanner {
  const calls = new Map<string, WidgetCallRow>();
  return {
    feed(line) {
      if (!shapes.lineProbe(line)) return;
      const call = shapes.callOf(line);
      if (call && !calls.has(call.callId)) {
        calls.set(call.callId, {
          ...call,
          input: capFields(call.input),
          status: call.status ?? null,
          output: call.output ?? null,
        });
      }
      shapes.resultOf?.(line, calls);
    },
    rows: () => [...calls.values()],
  };
}

/**
 * 扫描 widget 载体调用（时间序）。读不到 / 半路出错 → null（不猜）；
 * 同 callId 重放去重（先到者胜）。
 */
export async function scanWidgetCalls(
  lines: AsyncIterable<string>,
  shapes: WidgetScanShapes,
): Promise<WidgetCallRow[] | null> {
  const scanner = createWidgetScanner(shapes);
  try {
    for await (const line of lines) scanner.feed(line);
  } catch {
    return null; // 读到一半断了（文件被清、编码坏了）：不交半份
  }
  return scanner.rows();
}
