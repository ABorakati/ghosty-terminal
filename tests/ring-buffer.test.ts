import { describe, expect, it } from "vitest";
import { ByteRing } from "../server/ring-buffer";

function dump(ring: ByteRing, offset = 0, size = 64): Buffer {
  const target = Buffer.alloc(size, 0x2e);
  const written = ring.copyTo(target, offset);
  return target.subarray(offset, offset + written);
}

const bytes = (text: string) => Buffer.from(text, "utf8");

describe("ByteRing", () => {
  it("returns appended bytes in order while under capacity", () => {
    const ring = new ByteRing(16);
    ring.append(bytes("abc"));
    ring.append(bytes("def"));
    expect(ring.byteLength).toBe(6);
    expect(dump(ring).toString()).toBe("abcdef");
  });

  it("is empty before anything is appended", () => {
    const ring = new ByteRing(8);
    expect(ring.byteLength).toBe(0);
    expect(dump(ring).length).toBe(0);
  });

  it("keeps exactly the newest bytes once an append wraps around the end", () => {
    const ring = new ByteRing(8);
    ring.append(bytes("abcdef"));
    ring.append(bytes("ghij"));
    expect(ring.byteLength).toBe(8);
    expect(dump(ring).toString()).toBe("cdefghij");
  });

  it("stays correct across many small appends that wrap repeatedly", () => {
    const ring = new ByteRing(7);
    let all = "";
    for (let n = 0; n < 50; n++) {
      const piece = String.fromCharCode(97 + (n % 26)).repeat((n % 3) + 1);
      all += piece;
      ring.append(bytes(piece));
      expect(dump(ring).toString(), `after append ${n}`).toBe(all.slice(-7));
    }
  });

  it("keeps only the tail of a single chunk larger than the capacity", () => {
    const ring = new ByteRing(4);
    ring.append(bytes("abcdefghij"));
    expect(ring.byteLength).toBe(4);
    expect(dump(ring).toString()).toBe("ghij");
  });

  it("replaces existing contents when a chunk exactly fills the capacity", () => {
    const ring = new ByteRing(4);
    ring.append(bytes("xy"));
    ring.append(bytes("abcd"));
    expect(dump(ring).toString()).toBe("abcd");
  });

  it("appends correctly after an oversized chunk reset the start offset", () => {
    const ring = new ByteRing(4);
    ring.append(bytes("abcdefgh"));
    ring.append(bytes("ij"));
    expect(dump(ring).toString()).toBe("ghij");
  });

  it("writes at the requested offset and returns the count", () => {
    const ring = new ByteRing(8);
    ring.append(bytes("hello"));
    const target = Buffer.alloc(10, 0x2d);
    expect(ring.copyTo(target, 3)).toBe(5);
    expect(target.toString()).toBe("---hello--");
  });

  it("starts a copy on a character boundary after dropping bytes mid-character", () => {
    const ring = new ByteRing(5);
    // "héllo!" is 68 c3 a9 6c 6c 6f 21; keeping the last five starts on the continuation byte a9.
    ring.append(bytes("héllo!"));
    expect(ring.byteLength).toBe(5);
    const copied = dump(ring);
    expect(copied.toString()).toBe("llo!");
    expect(copied.length).toBe(4);
  });

  it("skips a partial multibyte character produced by wrap-around overflow", () => {
    const ring = new ByteRing(6);
    ring.append(bytes("ab✓cd")); // 61 62 e2 9c 93 63 64 = 7 bytes into 6 -> drops 'a' only
    expect(dump(ring).toString()).toBe("b✓cd");
    ring.append(bytes("e")); // drops 'b'
    expect(dump(ring).toString()).toBe("✓cde");
    ring.append(bytes("f")); // drops e2, leaving continuation bytes first
    expect(dump(ring).toString()).toBe("cdef");
  });

  it("does not skip leading bytes when nothing was ever dropped", () => {
    const ring = new ByteRing(4);
    ring.append(Uint8Array.from([0x80, 0x41]));
    expect([...dump(ring)]).toEqual([0x80, 0x41]);
    const exact = new ByteRing(2);
    exact.append(Uint8Array.from([0x80, 0x41]));
    expect([...dump(exact)]).toEqual([0x80, 0x41]);
  });

  it("accepts plain Uint8Array views", () => {
    const ring = new ByteRing(8);
    const backing = new Uint8Array([0, 0, 104, 105, 0]);
    ring.append(backing.subarray(2, 4));
    expect(dump(ring).toString()).toBe("hi");
  });
});
