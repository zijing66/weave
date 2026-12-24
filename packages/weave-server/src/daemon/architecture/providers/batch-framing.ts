export const MAX_PROVIDER_MESSAGE_BYTES = 8 * 1024 * 1024;

export function encodeJsonRpc(message: Record<string, unknown>): string {
  return `${JSON.stringify(message)}\n`;
}

export class LineFramer {
  private buffer = Buffer.alloc(0);
  private readonly maxBytes: number;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onError: (error: Error) => void,
    maxBytes = MAX_PROVIDER_MESSAGE_BYTES,
  ) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | string): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
    if (this.buffer.length > this.maxBytes * 2) {
      this.onError(new Error('provider-output-too-large'));
      this.buffer = Buffer.alloc(0);
      return;
    }
    let idx = this.buffer.indexOf(0x0a);
    while (idx >= 0) {
      let line = this.buffer.subarray(0, idx);
      this.buffer = this.buffer.subarray(idx + 1);
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      if (line.length > this.maxBytes) {
        this.onError(new Error('provider-message-too-large'));
      } else if (line.length > 0) {
        this.onLine(line.toString('utf8'));
      }
      idx = this.buffer.indexOf(0x0a);
    }
  }

  end(): void {
    if (this.buffer.length > 0) {
      const rest = this.buffer.toString('utf8').trim();
      if (rest) this.onLine(rest);
    }
    this.buffer = Buffer.alloc(0);
  }
}

export class ContentLengthFramer {
  private buffer = Buffer.alloc(0);

  constructor(
    private readonly onMessage: (value: unknown) => void,
    private readonly onError: (error: Error) => void,
    private readonly maxBytes = MAX_PROVIDER_MESSAGE_BYTES,
  ) {}

  push(chunk: Buffer | string): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString('utf8');
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        this.onError(new Error('invalid-content-length-header'));
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      if (length > this.maxBytes) {
        this.buffer = Buffer.alloc(0);
        this.onError(new Error('provider-message-too-large'));
        return;
      }
      const total = headerEnd + 4 + length;
      if (this.buffer.length < total) return;
      const payload = this.buffer.subarray(headerEnd + 4, total).toString('utf8');
      this.buffer = this.buffer.subarray(total);
      try {
        this.onMessage(JSON.parse(payload));
      } catch {
        this.onError(new Error('invalid-json'));
      }
    }
  }
}
