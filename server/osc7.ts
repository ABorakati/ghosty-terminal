import path from "node:path";

const PREFIX = Buffer.from("\x1b]7;");
const MAX_SEQUENCE_BYTES = 4096;
const WINDOWS = process.platform === "win32";

function urlToPath(url: string): string | null {
  const match = /^file:\/\/([^/]*)(\/.*)?$/i.exec(url);
  if (!match) return null;
  let result: string;
  try {
    result = decodeURIComponent(match[2] ?? "/");
  } catch {
    return null;
  }
  if (!WINDOWS) return result;
  if (/^\/[A-Za-z]:/.test(result)) return path.win32.normalize(result.slice(1));
  // A POSIX path inside WSL has no Windows equivalent the daemon could stat.
  return null;
}

/** Follows `ESC ] 7 ; file://host/path BEL|ST` in a byte stream and remembers the last directory. */
export class Osc7Tracker {
  cwd: string | undefined;
  private carry: Buffer | null = null;

  feed(chunk: Uint8Array): void {
    const view = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let data = this.carry ? Buffer.concat([this.carry, view]) : view;
    this.carry = null;
    let from = 0;
    for (;;) {
      const start = data.indexOf(PREFIX, from);
      if (start < 0) {
        this.keepPartialPrefix(data);
        return;
      }
      const bodyStart = start + PREFIX.length;
      const bell = data.indexOf(0x07, bodyStart);
      const terminator = data.indexOf("\x1b\\", bodyStart);
      const end = bell < 0 ? terminator : terminator < 0 ? bell : Math.min(bell, terminator);
      if (end < 0) {
        if (data.length - start < MAX_SEQUENCE_BYTES) this.carry = Buffer.from(data.subarray(start));
        return;
      }
      const directory = urlToPath(data.toString("utf8", bodyStart, end));
      if (directory) this.cwd = directory;
      from = end + 1;
      if (from >= data.length) return;
      data = data.subarray(from);
      from = 0;
    }
  }

  /** The chunk may end inside the 4-byte introducer. */
  private keepPartialPrefix(data: Buffer): void {
    for (let length = Math.min(PREFIX.length - 1, data.length); length > 0; length--) {
      if (data.subarray(data.length - length).equals(PREFIX.subarray(0, length))) {
        this.carry = Buffer.from(data.subarray(data.length - length));
        return;
      }
    }
  }
}
