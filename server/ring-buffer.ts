/** Fixed-capacity byte ring. Appending past the capacity drops the oldest bytes. */
export class ByteRing {
  private readonly storage: Buffer;
  private start = 0;
  private length = 0;
  private wrapped = false;

  constructor(private readonly capacity: number) {
    this.storage = Buffer.allocUnsafe(capacity);
  }

  get byteLength(): number {
    return this.length;
  }

  append(chunk: Uint8Array): void {
    let source = chunk;
    if (source.byteLength >= this.capacity) {
      this.wrapped = this.wrapped || this.length > 0 || source.byteLength > this.capacity;
      source = source.subarray(source.byteLength - this.capacity);
      this.storage.set(source, 0);
      this.start = 0;
      this.length = this.capacity;
      return;
    }
    const writeAt = (this.start + this.length) % this.capacity;
    const head = Math.min(source.byteLength, this.capacity - writeAt);
    this.storage.set(source.subarray(0, head), writeAt);
    this.storage.set(source.subarray(head), 0);
    const overflow = this.length + source.byteLength - this.capacity;
    if (overflow > 0) {
      this.start = (this.start + overflow) % this.capacity;
      this.length = this.capacity;
      this.wrapped = true;
    } else {
      this.length += source.byteLength;
    }
  }

  /**
   * Copies the buffered bytes into `target` at `offset` and returns the count written. After a drop,
   * leading UTF-8 continuation bytes are skipped so the copy starts on a character boundary.
   */
  copyTo(target: Uint8Array, offset: number): number {
    let skip = 0;
    if (this.wrapped) {
      while (skip < this.length && (this.storage[(this.start + skip) % this.capacity] & 0xc0) === 0x80) skip++;
    }
    const begin = (this.start + skip) % this.capacity;
    const total = this.length - skip;
    const head = Math.min(total, this.capacity - begin);
    target.set(this.storage.subarray(begin, begin + head), offset);
    target.set(this.storage.subarray(0, total - head), offset + head);
    return total;
  }
}
