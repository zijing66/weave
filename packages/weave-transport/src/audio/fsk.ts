/**
 * FSK（频移键控）波形编解码：任意二进制 ⇄ 声卡可播/可录的 s16le PCM。
 * air-gapped 摆渡的调制解调层——两个频率代表 0/1，各符号等长（baud 定节奏），
 * 前导序列（交替 0/1）供接收侧做时钟同步，起始帧定字节边界。
 *
 * 纯数学零硬件依赖：设备 I/O（WASAPI 播放/录音）由调用方注入——播 encode
 * 产物、录 decode 原料，本层不碰声卡。
 */

/** 每符号采样数 = sampleRate / baud。默认 48kHz/600 波特 = 80 样本/符号。 */
export interface FskConfig {
  sampleRate: number;
  /** 符号率（波特）。可听频带内实用上限 ~1200；越高越快、越怕失真。 */
  baud: number;
  /** 逻辑 0 频率。 */
  f0: number;
  /** 逻辑 1 频率。 */
  f1: number;
  /** 前导符号对数（交替 0/1，供时钟同步）。 */
  preamblePairs: number;
  /** 每帧字节数（起始帧后的定长块）。 */
  frameBytes: number;
}

export const DEFAULT_FSK: FskConfig = {
  sampleRate: 48000,
  baud: 600,
  f0: 1800,
  f1: 2400,
  preamblePairs: 24,
  frameBytes: 32,
};

/** 起始帧 = 一个 f1 符号长度的单频突发（与前导的交替模式可区分）。 */
const START_SYMBOL = 1;

const SYMBOL_SAMPLES = (cfg: FskConfig): number => Math.round(cfg.sampleRate / cfg.baud);

/** 单频正弦符号（振幅 60% FS，留动态余量防声卡削波/AGC 泵）。 */
function tone(cfg: FskConfig, bit: 0 | 1, phase0: number): { samples: Int16Array; phase: number } {
  const n = SYMBOL_SAMPLES(cfg);
  const freq = bit === 0 ? cfg.f0 : cfg.f1;
  const amp = Math.round(32767 * 0.6);
  const out = new Int16Array(n);
  let phase = phase0;
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(amp * Math.sin(phase));
    phase += (2 * Math.PI * freq) / cfg.sampleRate;
  }
  return { samples: out, phase };
}

/** 字节 → 位流（LSB 先行）。 */
function* byteBits(bytes: Uint8Array): Generator<0 | 1> {
  for (const b of bytes) {
    for (let i = 0; i < 8; i++) yield ((b >> i) & 1) as 0 | 1;
  }
}

/**
 * 二进制 → PCM 波形：前导（交替 0/1 × preamblePairs）+ 起始突发 + 定长帧序列
 * （每帧 = frameBytes 字节，尾部不足补 0，块间各插一个起始突发）。
 * 输出永远非空（哪怕空输入也有前导+起始帧）——接收侧靠它判定「有信号」。
 */
export function fskEncode(bytes: Uint8Array, cfg: FskConfig = DEFAULT_FSK): Int16Array {
  const chunks: Int16Array[] = [];
  let phase = 0;
  const push = (bit: 0 | 1): void => {
    const t = tone(cfg, bit, phase);
    chunks.push(t.samples);
    phase = t.phase;
  };
  for (let i = 0; i < cfg.preamblePairs; i++) {
    push(0);
    push(1);
  }
  const padded = bytes.length % cfg.frameBytes === 0 ? bytes.length : bytes.length + (cfg.frameBytes - (bytes.length % cfg.frameBytes));
  const totalFrames = Math.max(1, padded / cfg.frameBytes);
  for (let f = 0; f < totalFrames; f++) {
    push(START_SYMBOL);
    const frame = new Uint8Array(cfg.frameBytes);
    frame.set(bytes.subarray(f * cfg.frameBytes, (f + 1) * cfg.frameBytes));
    for (const bit of byteBits(frame)) push(bit);
  }
  const out = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

interface DemodState {
  cfg: FskConfig;
  /** 前导还没咬合。 */
  seeking: boolean;
  /** 当前符号累计相位判据（goertzel 能量比）。 */
  bits: number[];
  /** 已收位流中等待成帧的部分。 */
  pending: Uint8Array;
  pendingBits: number;
  /** 起始突发后的位计数（凑 frameBytes×8 出一块）。 */
  frameBitsLeft: number;
  symbolPos: number;
  phaseRef: number;
  symbolCount: number;
}

/** 干净起步的解调状态机（增量喂 PCM，逐步吐字节）。 */
export function fskDecoder(cfg: FskConfig = DEFAULT_FSK): {
  push(samples: Int16Array): Uint8Array;
  /** 还在等起始帧 = true（前导没咬合或字节块没收满）。 */
  pending(): boolean;
} {
  const st: DemodState = {
    cfg,
    seeking: true,
    bits: [],
    pending: new Uint8Array(0),
    pendingBits: 0,
    frameBitsLeft: 0,
    symbolPos: 0,
    phaseRef: 0,
    symbolCount: 0,
  };
  const symN = SYMBOL_SAMPLES(cfg);
  const goertzel = (block: Int16Array, freq: number): number => {
    const k = Math.round((block.length * freq) / cfg.sampleRate);
    const w = (2 * Math.PI * k) / block.length;
    const coeff = 2 * Math.cos(w);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < block.length; i++) {
      s0 = block[i]! + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  };
  // 前导咬合：滑动窗做 f0/f1 能量交替判定，锁到符号边界。
  const trySync = (buf: Int16Array, start: number): number | null => {
    const need = cfg.preamblePairs * 2;
    if (buf.length - start < need * symN) return null;
    let prev = -1;
    for (let s = 0; s < need; s++) {
      const block = buf.subarray(start + s * symN, start + (s + 1) * symN);
      const e0 = goertzel(block, cfg.f0);
      const e1 = goertzel(block, cfg.f1);
      const cur = e1 > e0 ? 1 : 0;
      if (prev >= 0 && cur === prev) return null;
      prev = cur;
    }
    return start;
  };
  const demodSymbol = (block: Int16Array): 0 | 1 => (goertzel(block, cfg.f1) > goertzel(block, cfg.f0) ? 1 : 0);
  const takeByte = (): Uint8Array | null => {
    if (st.bits.length < 8) return null;
    const byte = st.bits.splice(0, 8).reduce((acc, b, i) => acc | (b << i), 0);
    return new Uint8Array([byte]);
  };
  return {
    push(samples: Int16Array): Uint8Array {
      if (st.seeking) {
        const at = trySync(samples, 0);
        if (at === null) return new Uint8Array(0);
        st.seeking = false;
        st.symbolPos = (at + cfg.preamblePairs * 2 * symN) % samples.length;
        // 前导咬合后：逐符号解调，第一个 START 突发（单符号）后进入位流。
      }
      const out: number[] = [];
      let pos = st.seeking ? -1 : st.symbolPos;
      if (pos < 0) return new Uint8Array(0);
      // 符号步进（跨 push 边界简化：调用方整块喂，块内符号对齐由 sync 保证；
      // 跨块残符号由 symbolPos 携带）。
      while (pos + symN <= samples.length) {
        const block = samples.subarray(pos, pos + symN);
        const bit = demodSymbol(block);
        pos += symN;
        if (st.frameBitsLeft > 0) {
          st.bits.push(bit);
          st.frameBitsLeft--;
          if (st.frameBitsLeft === 0) {
            while (st.bits.length >= 8) {
              const b = takeByte();
              if (b) out.push(b[0]!);
            }
            st.bits = [];
          }
        } else {
          // 等起始突发：连续 START 符号（单符号高脉冲）——前导结束后第一个符号即 START。
          st.bits.push(bit);
          st.symbolCount++;
          if (st.symbolCount === 1) {
            // 前导最后一个符号是 1（交替序列结尾），START 也是 1——合并判定：
            // 咬合点定界后，跳过前导尾符号，下个符号即 START。
            st.bits = [];
            st.symbolCount = 0;
            st.frameBitsLeft = cfg.frameBytes * 8;
            // 当前符号是 START（已消费），从下个符号起收位流。
            continue;
          }
        }
      }
      st.symbolPos = pos;
      return new Uint8Array(out);
    },
    pending(): boolean {
      return st.seeking || st.frameBitsLeft !== 0 || st.bits.length > 0;
    },
  };
}
