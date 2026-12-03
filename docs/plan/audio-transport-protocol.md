# 传输协议抽象层设计（weave-transport）

> 状态：评审稿。落点 `packages/weave-transport`（npm 名 `@weavecode/transport`），私有包，不发布。
> 背景需求：宿主机读取虚拟机（Horizon/VMware 类）声卡输出；weave 内置一套传输协议抽象，任意传输协议（自研帧协议、RTP、WebRTC、WebSocket 流）都可对接实现。**音频协议是该抽象的第一个实现**（帧格式承载音频语义 + 配套编解码器），端到端 demo 走它。

## 1. 三层结构（依赖单向，上层只认下层接口）

```
┌──────────────────────────────────────────────────────┐
│  L3 采集源 / 消费端适配（插件层）                        │
│  Horizon 音频采集器（规划中，WASAPI loopback 捕获        │
│  Horizon Client 进程音频）等                            │
│  · 只依赖 L1 的会话门面接口（写 PCM 进、PCM 出）          │
│  · 不感知线上跑的是哪种传输协议                           │
├──────────────────────────────────────────────────────┤
│  L2 音频协议实现（首个协议：wa-frame + 配套 codec）       │
│  · 帧格式中承载音频语义：编解码、采样参数、时间戳、分片      │
│  · AudioCodec 接口 + PcmPassthrough / Ulaw 参考实现      │
│  · 流头帧（采样参数宣告）+ 数据帧                         │
├──────────────────────────────────────────────────────┤
│  L1 传输协议抽象（核心，音频无关）                        │
│  · TransportSession：连接管理、帧收发、会话生命周期        │
│  · 通用 MediaFrame（streamId/seq/timestamp/opaque payload）│
│  · 可靠性/乱序策略：重排缓冲、丢包检测、gap 事件            │
│  · 传输实现：Loopback（故障注入）/ DuplexStream / RTP 骨架 │
└──────────────────────────────────────────────────────┘
```

依赖方向：

- L3 → L1 的会话门面接口（`AudioStreamSink` / `AudioStreamSource`，见 §7）+ L2 的 `PcmChunk` 值类型；不 import 任何 transport/codec 实现名。
- L2 → L1 的 `TransportSession` / `MediaFrame` 接口；codec 实现只依赖值类型。
- L1 → 无（不依赖 L2/L3 的任何符号；`MediaFrame.payload` 不透明）。

## 2. L1：传输协议抽象（`src/transport/`）

### 2.1 值类型（`types.ts`）

```ts
/** 传输层货币：协议无关的媒体帧，payload 对传输层不透明 */
interface MediaFrame {
  streamId: number;      // u16；一条会话可多流，v1 单流恒 1
  seq: number;           // u32 单调递增，发送侧分配，回绕安全比较
  timestampMs: number;   // u32，首样本采集时刻，毫秒，回绕安全
  payload: Uint8Array;   // 上层（L2）语义，传输层不解包
  last?: boolean;        // 流末帧标志（L1 头部 bit0 承载）
}

/** 丢包缺口：接收侧重排超时后对缺段的上报，时长单位 = 毫秒（由帧 timestamp 推） */
interface StreamGap {
  streamId: number;
  fromSeq: number;       // 缺口起始 seq（含）
  count: number;         // 丢失帧数
  durationMs: number;    // 缺口时长（按缺帧 timestamp 差推算）
}
```

### 2.2 传输接口（`transport.ts`）

```ts
interface FrameTransport {
  readonly name: string;                 // 'waframe-loopback' | 'rtp' | ...
  /** 单帧 payload 上限；undefined = 不限 */
  readonly maxPayloadBytes?: number;
  open(): Promise<void>;
  close(): Promise<void>;
  send(frame: MediaFrame): void;         // 不可靠语义：调用即认为已交给协议栈
  onFrame(handler: (frame: MediaFrame) => void): () => void;  // 返回退订函数
}
```

约束：

- `send` 不向调用方抛网络异常——实现内部吞掉并可选 `onError` 回调（单帧失败不打断发送循环）。
- 不承诺有序、不承诺必达——序语义统一由 §2.3 接收管线兜底，RTP（可能乱序）与未来 TCP 型协议共用同一套逻辑。

### 2.3 可靠性/乱序策略（`receiver.ts`，L1 内建）

接收管线按 seq 重排 + 丢包检测，策略参数构造时给、全有默认：

```ts
interface ReceiverConfig {
  reorderTimeoutMs: number;   // 默认 40：等迟到帧的窗口，超时按丢包上报
  maxReorderDepth: number;    // 默认 16：重排缓冲深度上限，超出立即放行最老帧
}
```

- 重排：seq 升序放行；`seq > nextExpected` 进缓冲，`nextExpected` 到达或超窗冲刷。
- 丢包：超窗仍缺 → 产出 `StreamGap` 事件交给上层（L2 决定怎么补，L1 不知道 payload 是音频）。
- 回绕：u32 比较用 int32 回绕安全差值，不裸比大小。
- 统计快照 `stats()`：`received / delivered / lost / reordered / lateDropped`。

### 2.4 会话生命周期（`session.ts`）

```ts
interface TransportSession {
  readonly transport: FrameTransport;
  readonly receiver: FrameReceiver;      // §2.3
  start(): Promise<void>;                // transport.open + 挂接收管线
  stop(): Promise<void>;                 // 冲刷缓冲 + transport.close
  sendFrame(frame: MediaFrame): void;    // 分配 seq/timestamp 后走 transport
  onGap(handler: (gap: StreamGap) => void): () => void;
}
```

seq/timestampMs 由 session 分配（调用方只给 payload 与逻辑时刻），序号语义不随传输实现漂移。

## 3. L2：音频协议（首个协议实现，`src/audio/`）

### 3.1 帧语义（复用 L1 头 + payload 约定）

线上帧格式 = L1 通用头（§4，16 字节）+ L2 payload。L2 把 payload 首字节定义为帧类型：

| type | 名称 | payload |
|---|---|---|
| 0x01 | STREAM_HEADER | JSON：`{codec, sampleRate, channels, samplesPerPacket}`——流开张先发，接收侧据此构造解码器 |
| 0x02 | AUDIO_DATA | codec 产物原样（EncodedPacket.payload） |

**分片**：`samplesPerPacket` 由 codec 声明（如 20ms@48k = 960 样本），发送侧按此定长切片——一帧一包，L1 头的 timestampMs 即该包首样本时刻；超 transport `maxPayloadBytes` 的包由 L2 再切（v1 参考实现不触发）。

### 3.2 codec 接口（`codec.ts`）

```ts
interface AudioCodec {
  readonly name: string;                 // 'pcm-s16le' | 'ulaw' | ...
  readonly sampleRate: number;
  readonly channels: number;
  readonly samplesPerPacket: number;     // 每声道样本数/包
  encode(chunk: PcmChunk): EncodedPacket[];
  decode(packet: EncodedPacket): PcmChunk;
  /** 丢包隐藏：按缺口时长生成占位块。v1 默认 = 静音；接口位留给将来 PLC。 */
  conceal(durationSamples: number): PcmChunk;
}
```

- 同步纯函数、无内部可变状态；`decode` 对损坏 payload 抛 `AudioCodecError`，由接收管线捕获计 `decodeErrors`，不打断循环。
- 参考实现：`PcmPassthroughCodec`（零损耗基线）、`UlawCodec`（G.711 μ-law 查表，2:1 压缩，roundtrip 误差 ≤ 量化噪声峰值约 ±0.3% FS）。

### 3.3 音频会话（`audio-session.ts`，L2 对 L3 的门面）

```
发送：PcmChunk ─→ codec.encode ─→ 切 samplesPerPacket 定长包 ─→ TransportSession.sendFrame
接收：TransportSession.onFrame(type=0x02) ─→ codec.decode ─→ 出口回调
      TransportSession.onGap ─→ codec.conceal(durationMs→samples) ─→ 出口回调
```

两端以相同 codec 配置构造（v1 无握手续约；STREAM_HEADER 帧用于接收侧自检——与本地 codec 配置不符即报错，防「配错还继续解」）。

## 4. wa-frame 线上帧格式（L1 通用头，`transport/waframe.ts`）

固定 16 字节头 + payload，小端：

```
偏移  长度  字段
0     2    magic = 0x57 0x41（'W''A'）
2     1    version = 1
3     1    flags（bit0 = last，其余保留须为 0）
4     2    streamId（u16 LE）
6     4    seq（u32 LE）
10    4    timestampMs（u32 LE）
14    2    payloadLen（u16 LE，≤ 65535）
16    N    payload（L2 帧：type 字节 + 类型负载）
```

`WaFrameCodec`（字节流 ⇄ 帧编解码器，非 `FrameTransport`——它是自研帧协议的本体）：

- `encodeFrame(frame): Uint8Array`
- `pushBytes(bytes): MediaFrame[]` — 流式解包：**任意切分边界**（半帧缓存、粘帧批量吐出）
- 校验失败（magic/version/len 越界）→ 丢弃并报告坏字节偏移，不 resync（v1 假定 TCP 型字节流；RTP 自带包头不经过此格式）

## 5. L1 传输实现

| 实现 | 文件 | 说明 |
|---|---|---|
| `LoopbackTransport` | `transport/loopback.ts` | 内存直连，**故障注入**（drop 比例 / 乱序窗口 / 延迟），单测与 demo 底座 |
| `DuplexStreamTransport` | `transport/stream.ts` | 桥接 Node `Duplex`（socket/管道）：发送侧 WaFrameCodec 打包写流，接收侧喂字节解帧——真实字节流端到端 |
| `RtpTransport` | `transport/rtp.ts` | **适配器骨架**：RTP 头布局已定义、方法空实现 + 单测桩，证明 L1 插槽可扩展 |
| `TransportRegistry` | `registry.ts` | **插件插槽（产品口）**：任意传输协议（SCP 剪贴板、WebSocket 流…）以插件形态注册进来，见 §7 |
| `ScpTransport` / `ScpReceiver` | `transport/scp*.ts` | **SCP/USCP 剪贴板适配器（第二协议证明件，已落地）**：见 §10 |

## 10. SCP 适配器（light-work 超级复制协议，2026-12-01 落地）

### 10.1 帧语义映射

| SCP 消息 | 抽象层语义 |
|---|---|
| `START` | 连接宣告（流头）：transferId/fileIndex/filename/totalChunks/fileSize/mimeType |
| `CHUNK` | 数据帧：Base64 文件分块（payloadSize 显式携带，解码长度不符 = 坏块即停收） |
| `END` | 校验收尾：CRC32 全文件校验（USCP 跳过，checksum 恒 "0"） |
| `DONE` | 会话完成（参考实现 ×3 可靠发送 → 接收侧幂等） |
| `RETRANSMIT` | **可靠性策略插槽的 SCP 形态**：FrameReceiver 的 gap 事件在此升级为「请求对端从 fromSeq 重传」——音频 gap 走 conceal（丢包隐藏），文件 gap 走重传请求，同一事件源两种策略 |

取舍：RTP 骨架**保留**、SCP **并存新增**——两者介质正交（UDP vs 系统剪贴板），各自证明抽象层的不同侧面（实时流 vs 文件型批量、有连接 vs 无连接广播）。

### 10.2 剪贴板介质对抽象接口的反哺

系统剪贴板是「无连接广播 + 轮询拉取」介质，原接口假定 socket 语义（open 后帧自到）覆盖不了它。**已改接口**（如实记录）：

- `PollableTransport { poll(): MediaFrame[] }` 可选面：纯拉取介质实现之，宿主按拍驱动（`pollAsync()` 异步读 + `poll()` 同步消费缓存）；有推送能力的实现不实现（缺省语义 = 帧自到）。
- 同类介质从此有位：文件系统目录扫描、邮件箱、消息队列拉模式消费者。
- 广播去重：介质无「已读」概念，适配器自带同文本去重窗口（连读不重投）。
- `direction = half-duplex`（剪贴板同一时刻只有一份内容，天然走谈——§7.2 WalkieGate 的现实介质例证）。

### 10.3 实现纪律

- 自包含重写（不 import light-work 源码），golden case 与参考实现帧文本**双向逐字段对拍**（含 `encodeURIComponent` 文件名、CRC32 标准 IEEE 向量 cbf43926）。
- 重组/校验/缺块重传归 `ScpReceiver`（文件型批量传输的可靠性会话层）；`ScpTransport` 只管剪贴板读写与帧化。
- 验收：18 用例（golden 互解 7 / 传输 3 / 重组 7 / registry 并存 1）+ 全包回归 62 绿。

## 6. 待裁决的架构分歧

### 6.1 事件模型：回调注册 vs EventEmitter vs Web Streams

| 方案 | 优点 | 缺点 |
|---|---|---|
| **A. 回调注册（推荐）** | 零依赖、类型精确、时序确定、无监听器泄漏面 | 事件多了接口变宽（每层 ≤3 个回调，可控） |
| B. `node:events` EventEmitter | Node 惯例、动态加监听 | 类型弱（需泛型包装）、MaxListeners 警告、把纯 DSP/传输层绑到 Node 运行时 |
| C. Web Streams | 标准背压 | 实时音频流不适合背压（不能「暂停读」声卡）；API 噪声大 |

### 6.2 worker 线程

| 方案 | 优点 | 缺点 |
|---|---|---|
| **A. v1 不上 worker（推荐）** | 参考实现是直通/查表，48kHz 单声道 20ms 帧编解码 < 0.1ms/帧，主线程无压力 | 将来上重 codec（Opus）需重访 |
| B. codec 跑 worker_thread | 隔离 CPU | 跨线程拷贝/转移 Int16Array、worker 池管理，v1 收益为零 |

两案接口都不锁死：`AudioCodec` 保持同步纯函数，将来包 async worker 适配器只需加可选 `encodeAsync?`，届时另议。

## 7. 插件对接：抽象面由插件开发实现（产品口）

weave 的部分抽象面开放给 weave 插件实现——**传输协议与采集源都是插件插槽**，weave 本体只装配、不写死实现清单。

### 7.1 传输实现注册表（`src/registry.ts`，已落地）

```
TransportRegistry.register(name, factory)   // 插件登记自定义 FrameTransport
TransportRegistry.create(name, options)     // 宿主按名字取用（options 透传）
TransportRegistry.names()                   // 发现面（工具清单/设置页渲染用）
```

- 重名注册拒绝（防插件间静默覆盖）；退订函数幂等。
- 全局缺省单例 `transportRegistry`：插件与宿主共用；测试另起实例。
- 插件侧只 `implements FrameTransport`（连接管理/帧收发/生命周期），重排丢包等可靠性策略复用 L1 接收管线——剪贴板传输（SCP）、RTP、WebSocket 流都以这个形态进来。

### 7.2 Horizon 音频采集源（接口推演，骨架不实现）

后续以 weave 插件形式对接 Omni Horizon Client 采集（宿主机 WASAPI loopback 捕获 Horizon Client 进程音频 → 经传输协议发出）。插件只依赖 L1 会话门面 + L2 的 `PcmChunk` 值类型，不感知 wa-frame/RTP/任何协议名：

```ts
/** L3 插件实现的采集源接口（规划，落 weave-transport 的 src/source.ts 仅作类型锚点） */
interface AudioSourcePlugin {
  readonly id: string;                   // 'omni-horizon-client'
  start(sink: AudioSourceSink): Promise<void>;
  stop(): Promise<void>;
}

/** 会话门面：采集侧只看得到「写 PCM 进去」，编解码/分片/线上协议全部在门面后面 */
interface AudioSourceSink {
  /** 捕获线程每拍推送；门面内部走 L2 编码 + L1 发送 */
  writePcm(chunk: PcmChunk): void;
  /** 采集异常上报（设备拔出/进程退出等），门面负责收尾会话 */
  onError(err: Error): void;
}
```

推演要点：

- ** WASAPI 捕获节奏与传输解耦**：插件按捕获回调节奏 `writePcm`，门面负责凑满 `samplesPerPacket` 切片（尾部不足一包缓冲到下一拍），插件不感知包大小。
- **消费端对称**：`AudioStreamSource`（`onChunk(chunk): void` 门面）供播放/落盘端消费，同样是「PCM 出」不感知协议。
- **进程边界**：WASAPI loopback 在 weave daemon 进程内可行（Node 侧走原生绑定或子进程 helper），那是插件本体的实现细节，不进本抽象——门面契约只有「内存里的 PcmChunk」。
- 插件宿主形态沿用 weave 既有插件机制（plugin 面），本包只出类型与门面，不实现插件装载。

## 8. 单测计划（`packages/weave-transport/__tests__/`）

| 用例组 | 覆盖 |
|---|---|
| `pcm.test.ts` | 直通 roundtrip（逐样本相等）、μ-law roundtrip（容差断言）、非整包尾部样本 |
| `waframe.test.ts` | **帧边界**：单帧打包/解析、逐字节喂入（半帧缓存）、粘包批量、坏 magic/越界 len 拒识、last 标志 |
| `receiver.test.ts` | **乱序**：两帧交换后按序输出；**丢包**：gap 事件段位正确；乱序+丢包叠加；u32 seq 回绕 |
| `audio-session.test.ts` | STREAM_HEADER 不符报错、gap → conceal 时长换算、decode 坏包不断流 |
| `rtp.test.ts` | 骨架桩：构造不抛、接口形状契约（send/onFrame 为 noop 返回退订函数） |
| `e2e.test.ts` | **端到端验收基线**：正弦 PCM → UlawCodec 编码 → DuplexStreamTransport（内存 Duplex 对，经 WaFrameCodec 真实字节流）→ 故障注入（10% 丢包 + 乱序）→ 接收侧解码 → 与源 PCM 对齐比对（丢包缺口豁免） |

## 9. 明确不做（v1）

- WebRTC / Opus / 加密 / 拥塞控制——接口位已留（`FrameTransport` 换实现、`AudioCodec` 加实现），本体不做。
- 多流混音（streamId v1 恒 1）。
- 会话握手与动态重协商（STREAM_HEADER 只做自检不做续约）。
- Horizon 插件本体与 WASAPI 捕获实现——只出 §7 接口推演。
- 与 weave daemon/server 的任何集成——本包纯库，无 I/O 依赖（除 Node `stream` 类型）。
