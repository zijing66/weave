import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

/**
 * 转录的两种读法（旁白 / 回退 / 命令回显 / prompt 来源 / widget 等共用）：
 *
 * - **按行增量**：转录只追加，故记住「已消费到哪个字节」即可，每拍只读新增部分。
 *   游标必须落在行边界上——读一块、找最后一个 `\n`、只推进到那里，尾部那条没写完
 *   的长行下一拍连同新字节一起读（不押字符串、避免多字节字符被切断的偏移漂）。
 *   分块顺序读（1 MiB/块）不整份分配缓冲，几十 MB 的转录也不会一次吃满内存。
 * - **尾窗**：只关心文件末尾那点事实的（提问前说明）就别整份读进内存。
 */

/** 行级游标：已经完整消费掉的字节数（恒落在行边界）。`tail` 是游标前
 *  64 字节的指纹（文件被换掉/截断后重新长到同样大小时据此识别并重置）；
 *  `pendingNewline` 表示末尾那条无换行的完整行已消费，下一拍先吞掉补上的 `\n`。 */
export interface LineCursor {
  offset: number;
  tail?: string;
  pendingNewline?: boolean;
}

const TAIL_FINGERPRINT_BYTES = 64;

function readFingerprint(fd: number, offset: number): string | undefined {
  if (offset <= 0) return undefined;
  const n = Math.min(TAIL_FINGERPRINT_BYTES, offset);
  const buf = Buffer.allocUnsafe(n);
  const read = readSync(fd, buf, 0, n, offset - n);
  if (read !== n) return undefined;
  return buf.toString('hex');
}

/** 文件大小；读不到（已删/无权限）= null。 */
export function transcriptSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** 一行是不是完整的 JSON：转录每行一条 JSON，文件末尾没换行时用它判「写完了没」。 */
export function isCompleteJsonLine(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * 从游标处读到文件尾，按完整行逐条回调；游标推进到最后一个换行之后。
 * 末尾那条没有换行的行，只有 `isComplete` 认它写完了才一并回调并推进游标
 * （写了一半的行留给下一拍，否则半行会被当成坏行永久跳过）。
 * 文件被截断/换掉（size < offset）→ 游标归零从头来。读失败返回 false（调用方
 * 按「这一刻读不到」处理，不猜）。
 */
export function readNewLinesEach(
  path: string,
  cursor: LineCursor,
  size: number,
  onLine: (line: string) => void,
  isComplete: (line: string) => boolean = isCompleteJsonLine,
  onReset?: () => void,
): boolean {
  if (size < cursor.offset) {
    cursor.offset = 0;
    cursor.tail = undefined;
    cursor.pendingNewline = false;
    onReset?.();
  }
  if (size === 0) {
    cursor.offset = 0;
    cursor.tail = undefined;
    cursor.pendingNewline = false;
    return true;
  }
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    if (cursor.offset > 0 && cursor.tail !== undefined) {
      let fp: string | undefined;
      try {
        fp = readFingerprint(fd, cursor.offset);
      } catch {
        return false;
      }
      if (fp !== cursor.tail) {
        cursor.offset = 0;
        cursor.tail = undefined;
        cursor.pendingNewline = false;
        onReset?.();
      }
    }
    if (cursor.pendingNewline) {
      if (size <= cursor.offset) return true;
      const one = Buffer.allocUnsafe(1);
      let read: number;
      try {
        read = readSync(fd, one, 0, 1, cursor.offset);
      } catch {
        return false;
      }
      if (read === 1 && one[0] === 0x0a) cursor.offset += 1;
      cursor.pendingNewline = false;
    }
    if (size === cursor.offset) {
      cursor.tail = readFingerprint(fd, cursor.offset);
      return true;
    }
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - cursor.offset));
    let pos = cursor.offset;
    let pending: Buffer[] = [];
    while (pos < size) {
      const want = Math.min(buf.length, size - pos);
      let read: number;
      try {
        read = readSync(fd, buf, 0, want, pos);
      } catch {
        return false;
      }
      if (read <= 0) break;
      const chunkStart = pos;
      pos += read;
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, start);
        if (nl < 0 || nl >= read) break;
        const lineBuf =
          pending.length > 0
            ? Buffer.concat([...pending, buf.subarray(start, nl)])
            : buf.subarray(start, nl);
        pending = [];
        onLine(lineBuf.toString('utf8'));
        cursor.offset = chunkStart + nl + 1;
        start = nl + 1;
      }
      if (start < read) pending.push(Buffer.from(buf.subarray(start, read)));
    }
    if (pending.length > 0) {
      const rest = Buffer.concat(pending).toString('utf8');
      if (isComplete(rest)) {
        onLine(rest);
        cursor.offset = pos;
        cursor.pendingNewline = true;
      }
    }
    cursor.tail = readFingerprint(fd, cursor.offset);
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * `readNewLinesEach` 的异步版：分块读盘并周期性让出事件循环，大转录扫描不堵
 * 主线程。语义（游标推进、tail 指纹、末尾半行）与同步版一致。
 */
export async function readNewLinesEachAsync(
  path: string,
  cursor: LineCursor,
  size: number,
  onLine: (line: string) => void,
  isComplete: (line: string) => boolean = isCompleteJsonLine,
  onReset?: () => void,
): Promise<boolean> {
  if (size === 0) {
    cursor.offset = 0;
    cursor.tail = undefined;
    cursor.pendingNewline = false;
    return true;
  }
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch {
    return false;
  }
  const readFp = async (offset: number): Promise<string | undefined> => {
    if (offset <= 0) return undefined;
    const n = Math.min(TAIL_FINGERPRINT_BYTES, offset);
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await handle.read(buf, 0, n, offset - n);
    return bytesRead === n ? buf.toString('hex') : undefined;
  };
  try {
    if (size < cursor.offset) {
      const fp = await readFp(size).catch(() => undefined);
      cursor.offset = size;
      cursor.tail = fp;
      cursor.pendingNewline = false;
      onReset?.();
      return true;
    }
    if (cursor.offset > 0 && cursor.tail !== undefined) {
      let fp: string | undefined;
      try {
        fp = await readFp(cursor.offset);
      } catch {
        return false;
      }
      if (fp !== cursor.tail) {
        const atEnd = await readFp(size).catch(() => undefined);
        cursor.offset = size;
        cursor.tail = atEnd;
        cursor.pendingNewline = false;
        onReset?.();
        return true;
      }
    }
    if (cursor.pendingNewline) {
      if (size <= cursor.offset) return true;
      const one = Buffer.allocUnsafe(1);
      let read: number;
      try {
        ({ bytesRead: read } = await handle.read(one, 0, 1, cursor.offset));
      } catch {
        return false;
      }
      if (read === 1 && one[0] === 0x0a) cursor.offset += 1;
      cursor.pendingNewline = false;
    }
    if (size === cursor.offset) {
      try {
        cursor.tail = await readFp(cursor.offset);
      } catch {
        return false;
      }
      return true;
    }
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - cursor.offset));
    let pos = cursor.offset;
    let pending: Buffer[] = [];
    let linesSinceYield = 0;
    while (pos < size) {
      const want = Math.min(buf.length, size - pos);
      let read: number;
      try {
        ({ bytesRead: read } = await handle.read(buf, 0, want, pos));
      } catch {
        return false;
      }
      if (read <= 0) break;
      const chunkStart = pos;
      pos += read;
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, start);
        if (nl < 0 || nl >= read) break;
        const lineBuf =
          pending.length > 0
            ? Buffer.concat([...pending, buf.subarray(start, nl)])
            : buf.subarray(start, nl);
        pending = [];
        onLine(lineBuf.toString('utf8'));
        cursor.offset = chunkStart + nl + 1;
        start = nl + 1;
        linesSinceYield += 1;
        if (linesSinceYield >= 200) {
          linesSinceYield = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (start < read) pending.push(Buffer.from(buf.subarray(start, read)));
    }
    if (pending.length > 0) {
      const rest = Buffer.concat(pending).toString('utf8');
      if (isComplete(rest)) {
        onLine(rest);
        cursor.offset = pos;
        cursor.pendingNewline = true;
      }
    }
    try {
      cursor.tail = await readFp(cursor.offset);
    } catch {
      return false;
    }
    return true;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 从游标处读到文件尾，返回其中**完整的行**；游标推进规则同 `readNewLinesEach`。
 * 读失败返回 null。
 */
export function readNewLines(
  path: string,
  cursor: LineCursor,
  size: number,
  isComplete: (line: string) => boolean = isCompleteJsonLine,
): string[] | null {
  const lines: string[] = [];
  const ok = readNewLinesEach(path, cursor, size, (line) => lines.push(line), isComplete);
  return ok ? lines : null;
}

/** 读文件尾部 `bytes` 字节（不足则整份）。读不到 = null。 */
export function readTail(path: string, bytes: number): string | null {
  const size = transcriptSize(path);
  if (size === null) return null;
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const read = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export interface IncrementalState<T> {
  cur: LineCursor;
  value: T;
}

const INCREMENTAL_MAX = 64;

/**
 * 增量读一份 append-only 转录：按路径记住字节游标与累积状态，每拍只读新增字节
 * （首次读整份，之后 O(新增字节)）。文件被截断/换掉（size < offset）⇒ 状态重置；
 * 读不到（已删/无权限）⇒ 清掉游标返回 null。返回累积状态（调用方只读，不要原地改）。
 */
export function readIncremental<T>(
  path: string | null,
  states: Map<string, IncrementalState<T>>,
  init: () => T,
  onLine: (state: T, line: string) => void,
): T | null {
  if (!path) return null;
  const size = transcriptSize(path);
  if (size === null) {
    states.delete(path);
    return null;
  }
  const hit = states.get(path);
  states.delete(path);
  const entry = hit ?? { cur: { offset: 0 }, value: init() };
  let ok: boolean;
  try {
    ok = readNewLinesEach(
      path,
      entry.cur,
      size,
      (line) => onLine(entry.value, line),
      isCompleteJsonLine,
      () => {
        entry.value = init();
      },
    );
  } catch {
    return null;
  }
  if (!ok) return null;
  if (states.size >= INCREMENTAL_MAX) {
    const oldest = states.keys().next().value;
    if (oldest !== undefined) states.delete(oldest);
  }
  states.set(path, entry);
  return entry.value;
}
