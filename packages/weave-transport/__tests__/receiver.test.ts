import { describe, expect, it } from 'vitest';
import { FrameReceiver } from '../src/transport/receiver.js';
import type { MediaFrame } from '../src/types.js';

let clock = 0;
const now = () => clock;

function frame(seq: number): MediaFrame {
  return { streamId: 1, seq, timestampMs: 1000 + seq * 20, payload: new Uint8Array(4) };
}

function collect() {
  const frames: number[] = [];
  const gaps: { fromSeq: number; count: number; durationMs: number }[] = [];
  const receiver = new FrameReceiver({}, now);
  receiver.onFrame((f) => frames.push(f.seq));
  receiver.onGap((g) => gaps.push(g));
  return { frames, gaps, receiver };
}

describe('FrameReceiver 乱序', () => {
  it('首帧锚定后乱序到达仍按序输出（1 → 3,2）', () => {
    const { frames, gaps, receiver } = collect();
    receiver.push(frame(1));
    receiver.push(frame(3));
    receiver.push(frame(2));
    expect(frames).toEqual([1, 2, 3]);
    expect(gaps.length).toBe(0);
  });

  it('首帧锚定：先到的超前帧立即交付、其后迟到帧 lateDropped（会话恒从 STREAM_HEADER 开场）', () => {
    const { frames, receiver } = collect();
    receiver.push(frame(2));
    receiver.push(frame(1));
    expect(frames).toEqual([2]);
    expect(receiver.getStats().lateDropped).toBe(1);
  });

  it('超时窗口推进后放行缓冲', () => {
    const { frames, gaps, receiver } = collect();
    receiver.push(frame(1));
    receiver.push(frame(3));
    clock += 50; // > reorderTimeoutMs(40)
    receiver.tick();
    expect(frames).toEqual([1, 3]);
    expect(gaps.length).toBe(1);
    expect(gaps[0]).toMatchObject({ fromSeq: 2, count: 1 });
  });

  it('缓冲满深度上限立即放行最老帧', () => {
    const { frames, receiver } = collect();
    receiver.push(frame(1));
    for (let s = 3; s <= 18; s++) receiver.push(frame(s)); // depth 16
    expect(frames.length).toBeGreaterThan(1);
    expect(frames[1]).toBe(3);
  });
});

describe('FrameReceiver 丢包', () => {
  it('缺口报 gap：fromSeq/count/durationMs', () => {
    const { frames, gaps, receiver } = collect();
    receiver.push(frame(1));
    receiver.push(frame(4)); // 2,3 缺
    clock += 50;
    receiver.tick();
    expect(gaps[0]).toMatchObject({ fromSeq: 2, count: 2, durationMs: 60 });
    expect(frames).toEqual([1, 4]);
  });

  it('连续帧零 gap', () => {
    const { frames, gaps, receiver } = collect();
    for (let s = 1; s <= 10; s++) receiver.push(frame(s));
    expect(frames).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(gaps.length).toBe(0);
  });

  it('乱序+丢包叠加：迟到帧被 lateDropped，缺口照报', () => {
    const { frames, gaps, receiver } = collect();
    receiver.push(frame(1));
    receiver.push(frame(4));
    clock += 50;
    receiver.tick(); // gap 2..3，放行 4
    receiver.push(frame(2)); // 迟到
    expect(receiver.getStats().lateDropped).toBe(1);
    expect(frames).toEqual([1, 4]);
    expect(gaps[0]!.count).toBe(2);
  });
});

describe('FrameReceiver u32 seq 回绕', () => {
  it('回绕边界（0xfffffffe → 0xffffffff → 0）按序输出', () => {
    const { frames, gaps, receiver } = collect();
    receiver.push(frame(0xfffffffe));
    receiver.push(frame(0xffffffff));
    receiver.push(frame(0));
    receiver.push(frame(1));
    expect(frames).toEqual([0xfffffffe, 0xffffffff, 0, 1]);
    expect(gaps.length).toBe(0);
  });

  it('回绕后迟到帧正确判 lateDropped（裸比较会错判为超前）', () => {
    const { receiver } = collect();
    receiver.push(frame(0xffffffff));
    receiver.push(frame(0)); // next
    receiver.push(frame(2));
    clock += 50;
    receiver.tick();
    receiver.push(frame(0xfffffffe)); // 语义上远早于 0，int32 差值为负 → late
    expect(receiver.getStats().lateDropped).toBe(1);
  });
});
