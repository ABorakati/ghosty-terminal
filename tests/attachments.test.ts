import { mkdtemp, readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttachmentStore, sanitizeAttachmentName } from "../server/attachments";
import {
  type AttachmentResult,
  type AttachmentTransport,
  decodeChunkFrame,
  encodeChunkFrame,
  formatPastedPaths,
  quotePath,
  shouldUploadPaste,
  uploadAttachment,
} from "../shared/attachments";

const bytesOf = (size: number, fill = 1) => new Uint8Array(size).fill(fill);

describe("sanitizeAttachmentName", () => {
  it("drops directories and traversal but keeps the extension", () => {
    expect(sanitizeAttachmentName("../../etc/passwd.txt")).toBe("passwd.txt");
    expect(sanitizeAttachmentName("C:\\Users\\me\\..\\shot.PNG")).toBe("shot.PNG");
  });

  it("replaces spaces and shell metacharacters", () => {
    expect(sanitizeAttachmentName("my shot $(rm -rf) `x`;&.png")).toBe("my_shot_rm_-rf_x.png");
  });

  it("never yields an empty, hidden or dotted-only name", () => {
    expect(sanitizeAttachmentName("")).toBe("file");
    expect(sanitizeAttachmentName("..")).toBe("file");
    expect(sanitizeAttachmentName(".bashrc")).toBe("bashrc");
    expect(sanitizeAttachmentName("name...")).toBe("name");
  });

  it("takes the extension from the MIME type when the name has none", () => {
    expect(sanitizeAttachmentName("image", "image/png")).toBe("image.png");
    expect(sanitizeAttachmentName("clip", "image/jpeg; charset=x")).toBe("clip.jpg");
    expect(sanitizeAttachmentName("clip", "application/x-unknown")).toBe("clip");
  });

  it("avoids Windows reserved device names and caps the length", () => {
    expect(sanitizeAttachmentName("con.txt")).toBe("_con.txt");
    expect(sanitizeAttachmentName("NUL")).toBe("_NUL");
    const long = sanitizeAttachmentName(`${"a".repeat(300)}.png`);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith(".png")).toBe(true);
  });
});

describe("chunk frames and uploads", () => {
  it("round-trips a frame", () => {
    const id = "00112233445566778899aabbccddeeff";
    const frame = encodeChunkFrame(id, 7, new Uint8Array([9, 8, 7]));
    const decoded = decodeChunkFrame(frame);
    expect(decoded?.uploadId).toBe(id);
    expect(decoded?.index).toBe(7);
    expect([...(decoded?.payload ?? [])]).toEqual([9, 8, 7]);
  });

  it("rejects frames without a payload", () => {
    expect(decodeChunkFrame(new Uint8Array(20))).toBeNull();
    expect(() => encodeChunkFrame("nothex", 0, new Uint8Array(1))).toThrow();
  });

  describe("against a store", () => {
    let parentDir: string;
    let store: AttachmentStore;

    beforeEach(async () => {
      parentDir = await mkdtemp(path.join(tmpdir(), "attachments-test-"));
      store = new AttachmentStore({ tmpRoot: parentDir, sweepIntervalMs: 3_600_000 });
    });

    afterEach(async () => {
      await store.dispose();
      await rm(parentDir, { recursive: true, force: true });
    });

    const transportFor = (target: AttachmentStore, log: number[] = []): AttachmentTransport => ({
      async begin({ name, mime, size }) {
        return { uploadId: await target.begin(name, mime, size) };
      },
      async chunk(frame) {
        const decoded = decodeChunkFrame(frame);
        if (!decoded) throw new Error("bad frame");
        log.push(decoded.payload.byteLength);
        return { received: await target.chunk(decoded.uploadId, decoded.index, decoded.payload) };
      },
      async finish({ uploadId, chunks }): Promise<AttachmentResult> {
        const saved = await target.finish(uploadId, chunks);
        return { path: saved.path, style: "posix" };
      },
      async abort({ uploadId }) {
        return { ok: await target.abort(uploadId) };
      },
    });

    it("reassembles a multi-chunk upload byte for byte", async () => {
      const data = new Uint8Array(2_500);
      for (let i = 0; i < data.length; i++) data[i] = (i * 31) % 251;
      const sizes: number[] = [];
      const result = await uploadAttachment(transportFor(store, sizes), "photo one.png", "image/png", data, 1_000);
      expect(sizes).toEqual([1_000, 1_000, 500]);
      expect(path.basename(result.path)).toBe("photo_one.png");
      expect(path.isAbsolute(result.path)).toBe(true);
      expect(new Uint8Array(await readFile(result.path))).toEqual(data);
    });

    it("leaves no .part file behind and keeps the directory private to the store", async () => {
      const { path: saved } = await uploadAttachment(transportFor(store), "a.txt", "text/plain", bytesOf(10));
      expect(await readdir(path.dirname(saved))).toEqual(["a.txt"]);
      const roots = (await readdir(parentDir)).filter((entry) => entry.startsWith("paseo-ghostty-attachments-"));
      expect(roots).toHaveLength(1);
      expect(saved.startsWith(path.join(parentDir, roots[0]))).toBe(true);
    });

    it("rejects a file over the cap before anything is written", async () => {
      const small = new AttachmentStore({ tmpRoot: parentDir, maxFileBytes: 100 });
      await expect(small.begin("big.bin", "", 101)).rejects.toThrow(/larger/);
      expect(await readdir(parentDir)).toEqual([]);
      await small.dispose();
    });

    it("rejects out-of-order chunks and removes the partial file", async () => {
      const id = await store.begin("a.bin", "", 10);
      await expect(store.chunk(id, 1, bytesOf(10))).rejects.toThrow(/out of order/);
      await expect(store.finish(id, 1)).rejects.toThrow(/Unknown/);
    });

    it("rejects an upload that sends more than announced", async () => {
      const id = await store.begin("a.bin", "", 5);
      await expect(store.chunk(id, 0, bytesOf(6))).rejects.toThrow(/larger than announced/);
    });

    it("rejects an incomplete finish and cleans up", async () => {
      const id = await store.begin("a.bin", "", 10);
      await store.chunk(id, 0, bytesOf(4));
      await expect(store.finish(id, 1)).rejects.toThrow(/incomplete/);
      expect(store.reservedBytes).toBe(0);
      expect(store.paths()).toEqual([]);
    });

    it("aborts the partial upload when a transport call fails", async () => {
      const transport = transportFor(store);
      let calls = 0;
      const flaky: AttachmentTransport = {
        ...transport,
        chunk(frame) {
          calls += 1;
          if (calls === 2) return Promise.reject(new Error("network down"));
          return transport.chunk(frame);
        },
      };
      await expect(uploadAttachment(flaky, "a.bin", "", bytesOf(300), 100)).rejects.toThrow("network down");
      expect(store.reservedBytes).toBe(0);
      expect(store.paths()).toEqual([]);
    });
  });
});

describe("AttachmentStore limits", () => {
  let parentDir: string;
  let now = 0;

  beforeEach(async () => {
    parentDir = await mkdtemp(path.join(tmpdir(), "attachments-test-"));
    now = 1_000_000;
  });

  afterEach(async () => {
    await rm(parentDir, { recursive: true, force: true });
  });

  const put = async (store: AttachmentStore, name: string, size: number) => {
    const id = await store.begin(name, "", size);
    await store.chunk(id, 0, bytesOf(size));
    return (await store.finish(id, 1)).path;
  };

  it("evicts the oldest files when the quota is full", async () => {
    const store = new AttachmentStore({ tmpRoot: parentDir, quotaBytes: 100, now: () => now });
    const first = await put(store, "one.bin", 40);
    const second = await put(store, "two.bin", 40);
    const third = await put(store, "three.bin", 40);
    expect(store.paths()).toEqual([second, third]);
    await expect(stat(first)).rejects.toThrow();
    await expect(stat(second)).resolves.toBeTruthy();
    expect(store.storedBytes).toBe(80);
    await store.dispose();
  });

  it("counts uploads in progress against the quota", async () => {
    const store = new AttachmentStore({ tmpRoot: parentDir, quotaBytes: 100, now: () => now });
    const open = await store.begin("a.bin", "", 70);
    await expect(store.begin("b.bin", "", 40)).rejects.toThrow(/full/);
    await store.abort(open);
    await expect(store.begin("b.bin", "", 40)).resolves.toBeTruthy();
    await store.dispose();
  });

  it("deletes files after the TTL and keeps younger ones", async () => {
    const store = new AttachmentStore({
      tmpRoot: parentDir,
      ttlMs: 1_000,
      now: () => now,
      sweepIntervalMs: 3_600_000,
    });
    const old = await put(store, "old.bin", 10);
    now += 600;
    const young = await put(store, "young.bin", 10);
    now += 500;
    await store.sweep();
    expect(store.paths()).toEqual([young]);
    await expect(stat(old)).rejects.toThrow();
    await expect(stat(young)).resolves.toBeTruthy();
    await store.dispose();
  });

  it("abandons an upload that went quiet", async () => {
    const store = new AttachmentStore({ tmpRoot: parentDir, now: () => now, sweepIntervalMs: 3_600_000 });
    const id = await store.begin("a.bin", "", 10);
    now += 6 * 60 * 1000;
    await store.sweep();
    expect(store.reservedBytes).toBe(0);
    await expect(store.chunk(id, 0, bytesOf(10))).rejects.toThrow(/Unknown/);
    await store.dispose();
  });

  it("deletes everything and refuses new uploads after dispose", async () => {
    const store = new AttachmentStore({ tmpRoot: parentDir, now: () => now });
    const file = await put(store, "a.bin", 10);
    const open = await store.begin("b.bin", "", 10);
    await store.dispose();
    await expect(stat(file)).rejects.toThrow();
    expect(await readdir(parentDir)).toEqual([]);
    await expect(store.chunk(open, 0, bytesOf(10))).rejects.toThrow(/Unknown/);
    await expect(store.begin("c.bin", "", 10)).rejects.toThrow(/shut down/);
  });

  it("creates the private directory only on first use", async () => {
    const store = new AttachmentStore({ tmpRoot: parentDir });
    expect(await readdir(parentDir)).toEqual([]);
    await put(store, "a.bin", 1);
    expect(await readdir(parentDir)).toHaveLength(1);
    await store.dispose();
  });

  it("removes stale directories left by a crashed daemon", async () => {
    const stale = await mkdtemp(path.join(parentDir, "paseo-ghostty-attachments-"));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(stale, twoHoursAgo, twoHoursAgo);
    const store = new AttachmentStore({ tmpRoot: parentDir });
    await put(store, "a.bin", 1);
    await expect(stat(stale)).rejects.toThrow();
    await store.dispose();
  });
});

describe("path quoting", () => {
  it("leaves safe POSIX paths bare and single-quotes the rest", () => {
    expect(quotePath("/tmp/x/shot.png", "posix")).toBe("/tmp/x/shot.png");
    expect(quotePath("/tmp/my dir/shot.png", "posix")).toBe("'/tmp/my dir/shot.png'");
    expect(quotePath("/tmp/it's here/a.png", "posix")).toBe("'/tmp/it'\\''s here/a.png'");
    expect(quotePath("/tmp/$HOME/`x`/a.png", "posix")).toBe("'/tmp/$HOME/`x`/a.png'");
  });

  it("leaves safe Windows paths bare and double-quotes paths with spaces", () => {
    expect(quotePath("C:\\Temp\\x\\shot.png", "windows")).toBe("C:\\Temp\\x\\shot.png");
    expect(quotePath("C:\\Users\\John Smith\\AppData\\Local\\Temp\\a.png", "windows")).toBe(
      '"C:\\Users\\John Smith\\AppData\\Local\\Temp\\a.png"',
    );
  });

  it("uses PowerShell single quotes on Windows when the path has $ or a backtick", () => {
    expect(quotePath("C:\\Users\\a$b\\x.png", "windows")).toBe("'C:\\Users\\a$b\\x.png'");
    expect(quotePath("C:\\Users\\it's `x`\\x.png", "windows")).toBe("'C:\\Users\\it''s `x`\\x.png'");
  });

  it("joins paths with spaces and ends with one trailing space", () => {
    expect(formatPastedPaths(["/a/b.png", "/c d/e.png"], "posix")).toBe("/a/b.png '/c d/e.png' ");
  });
});

describe("shouldUploadPaste", () => {
  const png = { name: "image.png" };

  it("does nothing without files so text paste runs", () => {
    expect(shouldUploadPaste("hello", [])).toBe(false);
    expect(shouldUploadPaste("", [])).toBe(false);
  });

  it("uploads files with no text", () => {
    expect(shouldUploadPaste("", [png])).toBe(true);
    expect(shouldUploadPaste("  \n", [png])).toBe(true);
  });

  it("keeps real text that comes with an image (spreadsheet cells)", () => {
    expect(shouldUploadPaste("a\tb\n1\t2", [png])).toBe(false);
  });

  it("uploads when the text only names the copied files", () => {
    expect(shouldUploadPaste("image.png", [png])).toBe(true);
    expect(shouldUploadPaste("image.png\nnotes.txt", [png, { name: "notes.txt" }])).toBe(true);
    expect(shouldUploadPaste("image.png\nsomething else", [png])).toBe(false);
  });
});
