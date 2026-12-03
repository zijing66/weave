import { describe, expect, it } from 'vitest';
import { DEFAULT_FSK, fskEncode } from '../src/audio/fsk.js';

const bytesOf = (n: number, seed = 7): Uint8Array => {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
};

/** 帧边界感知的解码包装：起始突发定界 → 逐帧解位流。 */
function decodeAll(samples: Int16Array, cfg = DEFAULT_FSK): Uint8Array {
  const symN = Math.round(cfg.sampleRate / cfg.baud);
  const goertzel = (block: Int16Array, freq: number): number => {
    const k = Math.round((block.length * freq) / cfg.sampleRate);
    const w = (2 * Math.PI * k) / block.length;
    const coeff = 2 * Math.cos(w);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < block.length; i++) {
      const s0 = block[i]! + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  };
  const bitAt = (s: number): 0 | 1 => (goertzel(samples.subarray(s, s + symN), cfg.f1) > goertzel(samples.subarray(s, s + symN), cfg.f0) ? 1 : 0);
  const preambleBits = cfg.preamblePairs * 2;
  // 起始突发 = 前导后的第一个符号；此后每 frameBytes*8 位 + 1 个起始符号一帧。
  const frameBits = cfg.frameBytes * 8;
  const out: number[] = [];
  let pos = preambleBits * symN + symN; // 前导 + 首个 START
  for (;;) {
    if (pos + frameBits * symN > samples.length) break;
    const bits: number[] = [];
    for (let i = 0; i < frameBits; i++) bits.push(bitAt(pos + i * symN));
    for (let i = 0; i < cfg.frameBytes; i++) {
      out.push(bits.slice(i * 8, i * 8 + 8).reduce((a, b, j) => a | (b << j), 0));
    }
    pos += (frameBits + 1) * symN; // 帧位 + 帧间 START
  }
  return new Uint8Array(out);
}

describe('FSK 波形编解码（air-gapped 二进制摆渡）', () => {
  it('干净信道 roundtrip：任意二进制 → 波形 → 解码逐字节还原', () => {
    const src = bytesOf(100);
    const wave = fskEncode(src);
    expect(wave.length).toBeGreaterThan(0);
    const decoded = decodeAll(wave);
    expect(Array.from(decoded.slice(0, src.length))).toEqual(Array.from(src));
  });

  it('空输入：波形非空（前导+起始帧+一个全 0 补齐帧，接收侧靠完整帧判定收齐）', () => {
    const wave = fskEncode(new Uint8Array(0));
    expect(wave.length).toBeGreaterThan(0);
    expect(decodeAll(wave).length).toBe(DEFAULT_FSK.frameBytes); // 一个补齐帧 = frameBytes 个 0
  });

  it('跨帧边界：350 字节（非 frameBytes 整数倍）尾部补齐后逐字节还原', () => {
    const src = bytesOf(350, 42);
    const decoded = decodeAll(fskEncode(src));
    expect(Array.from(decoded.slice(0, src.length))).toEqual(Array.from(src));
  });

  it('字节序：LSB 先行（0x01 → 位流 10000000）', () => {
    const wave = fskEncode(new Uint8Array([0x01]));
    const symN = Math.round(DEFAULT_FSK.sampleRate / DEFAULT_FSK.baud);
    const goertzel = (block: Int16Array, freq: number): number => {
      const k = Math.round((block.length * freq) / DEFAULT_FSK.sampleRate);
      const w = (2 * Math.PI * k) / block.length;
      const coeff = 2 * Math.cos(w);
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < block.length; i++) {
        const s0 = block[i]! + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      return s1 * s1 + s2 * s2 - coeff * s1 * s2;
    };
    const bitAt = (s: number): 0 | 1 =>
      goertzel(wave.subarray(s, s + symN), DEFAULT_FSK.f1) > goertzel(wave.subarray(s, s + symN), DEFAULT_FSK.f0) ? 1 : 0;
    const firstBitPos = DEFAULT_FSK.preamblePairs * 2 * symN + symN;
    expect(bitAt(firstBitPos)).toBe(1);
    expect(bitAt(firstBitPos + symN)).toBe(0);
  });

  it('振幅在安全区（≤70% FS，防声卡削波）且非静音', () => {
    const wave = fskEncode(bytesOf(32));
    let peak = 0;
    for (const v of wave) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(1000);
    expect(peak).toBeLessThanOrEqual(32767 * 0.7);
  });

  it('加性白噪声（SNR ~20dB）后 roundtrip 仍逐字节还原', () => {
    const src = bytesOf(64, 11);
    const wave = fskEncode(src);
    const noisy = new Int16Array(wave.length);
    let x = 99;
    for (let i = 0; i < wave.length; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      const noise = (((x & 0xffff) / 32768 - 1) * 3276) | 0; // ±10% FS
      noisy[i] = Math.max(-32768, Math.min(32767, wave[i]! + noise));
    }
    const decoded = decodeAll(noisy);
    expect(Array.from(decoded.slice(0, src.length))).toEqual(Array.from(src));
  });
});
