import type { TerminalOutputView } from "./types.ts";

interface Chunk {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export class OutputBuffer {
  private chunks: Array<Chunk | undefined> = [];
  private head = 0;
  private retainedBytes = 0;
  private cachedText = "";
  private cacheValid = true;
  private _totalBytes = 0;
  private _truncatedBytes = 0;
  private _version = 0;
  spillPath?: string;
  spillTruncated = false;
  private readonly maxRetainedBytes: number;
  private readonly spill?: (chunk: string) => void;

  constructor(maxRetainedBytes: number, spill?: (chunk: string) => void) {
    this.maxRetainedBytes = maxRetainedBytes;
    this.spill = spill;
  }

  get totalBytes(): number {
    return this._totalBytes;
  }

  private compact(): void {
    if (this.head >= 256 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  push(text: string): void {
    if (!text) return;
    this.spill?.(text);
    const bytes = Buffer.byteLength(text, "utf8");
    const chunk: Chunk = {
      start: this._totalBytes,
      end: this._totalBytes + bytes,
      text,
    };
    this._totalBytes += bytes;
    this._version++;

    if (bytes >= this.maxRetainedBytes) {
      const raw = Buffer.from(text, "utf8");
      let start = Math.max(0, raw.length - this.maxRetainedBytes);
      while (start < raw.length && (raw[start]! & 0xc0) === 0x80) start++;
      const retained = raw.subarray(start).toString("utf8");
      const retainedBytes = Buffer.byteLength(retained, "utf8");
      this.chunks = [
        {
          start: chunk.end - retainedBytes,
          end: chunk.end,
          text: retained,
        },
      ];
      this.head = 0;
      this.retainedBytes = retainedBytes;
      this._truncatedBytes = this._totalBytes - this.retainedBytes;
      this.cacheValid = false;
      return;
    }

    this.chunks.push(chunk);
    this.retainedBytes += bytes;
    while (this.retainedBytes > this.maxRetainedBytes && this.chunks.length - this.head > 1) {
      const removed = this.chunks[this.head]!;
      this.chunks[this.head++] = undefined;
      this.retainedBytes -= removed.end - removed.start;
      this._truncatedBytes = removed.end;
    }
    this.compact();
    this.cacheValid = false;
  }

  readSince(cursor: number | undefined): {
    text: string;
    cursor: number;
    omittedBytes: number;
  } {
    const requested =
      Number.isSafeInteger(cursor) && (cursor ?? 0) >= 0
        ? Math.min(cursor!, this._totalBytes)
        : Math.max(0, this._totalBytes - this.retainedBytes);
    const firstAvailable = this.chunks[this.head]?.start ?? this._totalBytes;
    const effective = Math.max(requested, firstAvailable);
    const omittedBytes = Math.max(0, firstAvailable - requested);
    if (effective >= this._totalBytes || this.head >= this.chunks.length) {
      return { text: "", cursor: this._totalBytes, omittedBytes };
    }
    // Binary-search for the first chunk with chunk.end > effective.
    let lo = this.head;
    let hi = this.chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.chunks[mid]!.end <= effective) lo = mid + 1;
      else hi = mid;
    }
    const parts: string[] = [];
    for (let index = lo; index < this.chunks.length; index++) {
      const chunk = this.chunks[index]!;
      if (chunk.start >= effective) {
        parts.push(chunk.text);
      } else {
        const skip = effective - chunk.start;
        const raw = Buffer.from(chunk.text, "utf8");
        let offset = Math.min(skip, raw.length);
        while (offset < raw.length && (raw[offset]! & 0xc0) === 0x80) offset++;
        parts.push(raw.subarray(offset).toString("utf8"));
      }
    }
    return { text: parts.join(""), cursor: this._totalBytes, omittedBytes };
  }

  /** Return at most the last maxBytes of retained output without joining the full buffer. */
  tailText(maxBytes: number): string {
    if (maxBytes <= 0 || this.head >= this.chunks.length) return "";
    let collected = 0;
    const tail: string[] = [];
    for (let index = this.chunks.length - 1; index >= this.head && collected < maxBytes; index--) {
      const chunk = this.chunks[index]!;
      const chunkBytes = chunk.end - chunk.start;
      if (collected + chunkBytes <= maxBytes) {
        tail.push(chunk.text);
        collected += chunkBytes;
      } else {
        const remaining = maxBytes - collected;
        const raw = Buffer.from(chunk.text, "utf8");
        let start = Math.max(0, raw.length - remaining);
        while (start < raw.length && (raw[start]! & 0xc0) === 0x80) start++;
        tail.push(raw.subarray(start).toString("utf8"));
        collected = maxBytes;
      }
    }
    return tail.reverse().join("");
  }

  private joinText(): string {
    if (!this.cacheValid) {
      const parts: string[] = [];
      for (let index = this.head; index < this.chunks.length; index++) parts.push(this.chunks[index]!.text);
      this.cachedText = parts.join("");
      this.cacheValid = true;
    }
    return this.cachedText;
  }

  view(): TerminalOutputView {
    const buffer = this;
    return {
      get text() {
        return buffer.joinText();
      },
      totalBytes: this._totalBytes,
      truncatedBytes: this._truncatedBytes,
      cursor: this._totalBytes,
      version: this._version,
      spillPath: this.spillPath,
      spillTruncated: this.spillTruncated,
      tailText: (maxBytes: number) => buffer.tailText(maxBytes),
    };
  }
}
