import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  ATTACHMENT_ID_BYTES,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_QUOTA_BYTES,
  ATTACHMENT_TTL_MS,
  attachmentAbort,
  attachmentBegin,
  attachmentChunk,
  attachmentFinish,
  decodeChunkFrame,
  type AttachmentResult,
  type AttachmentStyle,
} from "../shared/attachments";

const ROOT_PREFIX = "paseo-ghostty-attachments-";
const SWEEP_INTERVAL_MS = 60_000;
const PENDING_IDLE_MS = 5 * 60 * 1000;
const MAX_PENDING_UPLOADS = 16;
const MAX_NAME_CHARS = 100;
const STALE_ROOT_MS = 60 * 60 * 1000;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/tiff": ".tiff",
  "image/heic": ".heic",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
};

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

/**
 * A safe single path segment: no directories, no traversal, no shell metacharacters, no spaces.
 * The extension survives (and comes from the MIME type when the name has none).
 */
export function sanitizeAttachmentName(rawName: string, mime = ""): string {
  const base = rawName.split(/[\\/]/).pop() ?? "";
  let cleaned = base
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "");
  const dot = cleaned.lastIndexOf(".");
  let stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  let ext = dot > 0 ? cleaned.slice(dot) : "";
  if (ext.length > 16) {
    stem = cleaned;
    ext = "";
  }
  if (ext === "") ext = MIME_EXTENSIONS[mime.split(";")[0].trim().toLowerCase()] ?? "";
  stem = stem.slice(0, MAX_NAME_CHARS - ext.length).replace(/[._]+$/, "");
  if (stem === "") stem = "file";
  cleaned = `${stem}${ext}`;
  return WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned;
}

interface StoredFile {
  readonly dir: string;
  readonly path: string;
  readonly size: number;
  readonly savedAt: number;
}

interface PendingUpload {
  readonly id: string;
  readonly dir: string;
  readonly partPath: string;
  readonly finalPath: string;
  readonly declaredSize: number;
  readonly handle: FileHandle;
  /** Serializes writes so chunks land in order. */
  tail: Promise<void>;
  nextIndex: number;
  received: number;
  closed: boolean;
  lastActivity: number;
}

export interface AttachmentStoreOptions {
  /** Parent of the private directory. Defaults to `os.tmpdir()`. */
  tmpRoot?: string;
  now?: () => number;
  ttlMs?: number;
  quotaBytes?: number;
  maxFileBytes?: number;
  /** Disable the background sweep timer (tests call `sweep` themselves). */
  sweepIntervalMs?: number;
}

/**
 * Private, bounded storage for uploaded files. The directory is created on first use, files are
 * written to `<name>.part` and renamed on `finish`, the oldest files go when the quota is full,
 * files expire after the TTL, and `dispose` deletes everything.
 */
export class AttachmentStore {
  private readonly tmpRoot: string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly quotaBytes: number;
  private readonly maxFileBytes: number;
  private readonly sweepIntervalMs: number;
  /** Oldest first: Map keeps insertion order. */
  private readonly stored = new Map<string, StoredFile>();
  private readonly pending = new Map<string, PendingUpload>();
  /** Declared size of every upload from `begin` until it finishes or ends, by upload id. */
  private readonly reservations = new Map<string, number>();
  private rootPromise: Promise<string> | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  constructor(options: AttachmentStoreOptions = {}) {
    this.tmpRoot = options.tmpRoot ?? tmpdir();
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? ATTACHMENT_TTL_MS;
    this.quotaBytes = options.quotaBytes ?? ATTACHMENT_QUOTA_BYTES;
    this.maxFileBytes = options.maxFileBytes ?? ATTACHMENT_MAX_FILE_BYTES;
    this.sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  }

  /** Bytes held by finished files. */
  get storedBytes(): number {
    let total = 0;
    for (const file of this.stored.values()) total += file.size;
    return total;
  }

  /** Bytes reserved by uploads in progress (their declared sizes). */
  get reservedBytes(): number {
    let total = 0;
    for (const size of this.reservations.values()) total += size;
    return total;
  }

  /** Paths of the finished files, oldest first. */
  paths(): string[] {
    return [...this.stored.values()].map((file) => file.path);
  }

  async begin(name: string, mime: string, size: number): Promise<string> {
    if (this.disposed) throw new Error("Attachment storage is shut down.");
    if (!Number.isInteger(size) || size < 1) throw new Error("The file is empty.");
    if (size > this.maxFileBytes) {
      throw new Error(`The file is larger than ${Math.floor(this.maxFileBytes / (1024 * 1024))} MiB.`);
    }
    if (this.reservations.size >= MAX_PENDING_UPLOADS) throw new Error("Too many uploads in progress.");
    await this.sweep();
    if (this.disposed) throw new Error("Attachment storage is shut down.");
    if (this.reservedBytes + size > this.quotaBytes) throw new Error("Attachment storage is full.");
    // Reserve and evict before any further await so concurrent uploads cannot oversubscribe the quota.
    const id = randomBytes(ATTACHMENT_ID_BYTES).toString("hex");
    this.reservations.set(id, size);
    const evicted: StoredFile[] = [];
    while (this.storedBytes + this.reservedBytes > this.quotaBytes) {
      const oldest = this.stored.entries().next();
      if (oldest.done) break;
      this.stored.delete(oldest.value[0]);
      evicted.push(oldest.value[1]);
    }
    let dir = "";
    try {
      await Promise.all(evicted.map((file) => removeDir(file.dir)));
      const root = await this.ensureRoot();
      dir = path.join(root, randomBytes(6).toString("hex"));
      await mkdir(dir, { mode: 0o700 });
      const finalPath = path.join(dir, sanitizeAttachmentName(name, mime));
      const partPath = `${finalPath}.part`;
      const handle = await open(partPath, "wx", 0o600);
      this.pending.set(id, {
        id,
        dir,
        partPath,
        finalPath,
        declaredSize: size,
        handle,
        tail: Promise.resolve(),
        nextIndex: 0,
        received: 0,
        closed: false,
        lastActivity: this.now(),
      });
    } catch (error) {
      this.reservations.delete(id);
      await removeDir(dir);
      throw error;
    }
    if (this.disposed) {
      await this.abort(id);
      throw new Error("Attachment storage is shut down.");
    }
    return id;
  }

  /** Appends one chunk. Chunks must arrive in order starting at 0. Returns bytes received so far. */
  async chunk(uploadId: string, index: number, payload: Uint8Array): Promise<number> {
    const upload = this.requireOpen(uploadId);
    if (index !== upload.nextIndex) {
      await this.abort(uploadId);
      throw new Error(`Chunk ${index} arrived out of order (expected ${upload.nextIndex}).`);
    }
    if (upload.received + payload.byteLength > upload.declaredSize) {
      await this.abort(uploadId);
      throw new Error("The upload is larger than announced.");
    }
    upload.nextIndex += 1;
    upload.received += payload.byteLength;
    upload.lastActivity = this.now();
    const write = upload.tail.then(() => writeAll(upload.handle, payload));
    upload.tail = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      await this.abort(uploadId);
      throw error;
    }
    return upload.received;
  }

  async finish(uploadId: string, chunks: number): Promise<{ path: string; size: number }> {
    const upload = this.requireOpen(uploadId);
    upload.closed = true;
    try {
      await upload.tail;
      if (upload.nextIndex !== chunks || upload.received !== upload.declaredSize) {
        throw new Error(
          `The upload is incomplete: got ${upload.received} of ${upload.declaredSize} bytes in ${upload.nextIndex} of ${chunks} chunks.`,
        );
      }
      await upload.handle.close();
      await rename(upload.partPath, upload.finalPath);
      if (this.disposed) throw new Error("Attachment storage is shut down.");
    } catch (error) {
      this.release(uploadId);
      await upload.handle.close().catch(() => undefined);
      await removeDir(upload.dir);
      throw error;
    }
    this.release(uploadId);
    this.stored.set(upload.dir, {
      dir: upload.dir,
      path: upload.finalPath,
      size: upload.declaredSize,
      savedAt: this.now(),
    });
    return { path: upload.finalPath, size: upload.declaredSize };
  }

  /** Discards an upload that is still receiving chunks. Returns whether there was one. */
  async abort(uploadId: string): Promise<boolean> {
    const upload = this.pending.get(uploadId);
    if (!upload || upload.closed) return false;
    upload.closed = true;
    this.release(uploadId);
    await upload.tail;
    await upload.handle.close().catch(() => undefined);
    await removeDir(upload.dir);
    return true;
  }

  /** Deletes expired files and abandoned uploads. */
  async sweep(): Promise<void> {
    const now = this.now();
    const removals: Promise<unknown>[] = [];
    for (const [key, file] of this.stored) {
      if (now - file.savedAt < this.ttlMs) continue;
      this.stored.delete(key);
      removals.push(removeDir(file.dir));
    }
    for (const upload of [...this.pending.values()]) {
      if (now - upload.lastActivity >= PENDING_IDLE_MS) removals.push(this.abort(upload.id));
    }
    await Promise.all(removals);
  }

  /** Stops the timer, closes uploads and deletes the private directory. Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.pending.keys()].map((id) => this.abort(id)));
    this.stored.clear();
    const rootPromise = this.rootPromise;
    this.rootPromise = null;
    if (rootPromise) await removeDir(await rootPromise.catch(() => ""));
  }

  private release(uploadId: string): void {
    this.pending.delete(uploadId);
    this.reservations.delete(uploadId);
  }

  private requireOpen(uploadId: string): PendingUpload {
    const upload = this.pending.get(uploadId);
    if (!upload || upload.closed) throw new Error("Unknown or finished upload.");
    return upload;
  }

  private ensureRoot(): Promise<string> {
    if (!this.rootPromise) {
      this.rootPromise = (async () => {
        await purgeStaleRoots(this.tmpRoot, this.now());
        const root = await mkdtemp(path.join(this.tmpRoot, ROOT_PREFIX));
        await chmod(root, 0o700).catch(() => undefined);
        if (!this.disposed) {
          const timer = setInterval(() => void this.sweep().catch(() => undefined), this.sweepIntervalMs);
          // The project typechecks without Node's globals, so `setInterval` is typed as a number; at
          // runtime it is a Node Timeout, and `unref` keeps the sweep from holding the daemon open.
          const nodeTimer: { unref?: () => void } = timer as unknown as { unref?: () => void };
          nodeTimer.unref?.();
          this.timer = timer;
        }
        return root;
      })();
      this.rootPromise.catch(() => {
        this.rootPromise = null;
      });
    }
    return this.rootPromise;
  }
}

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    offset += bytesWritten;
  }
}

async function removeDir(dir: string): Promise<void> {
  if (dir === "") return;
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/** A crashed daemon leaves its directory behind; remove directories nobody has touched for an hour. */
async function purgeStaleRoots(tmpRoot: string, now: number): Promise<void> {
  try {
    const entries = await readdir(tmpRoot);
    await Promise.all(
      entries
        .filter((entry) => entry.startsWith(ROOT_PREFIX))
        .map(async (entry) => {
          const dir = path.join(tmpRoot, entry);
          const info = await stat(dir).catch(() => null);
          if (info?.isDirectory() && now - info.mtimeMs > STALE_ROOT_MS) await removeDir(dir);
        }),
    );
  } catch {
    // Best effort: an unreadable temp directory must not block uploads.
  }
}

export function platformStyle(platform: string = process.platform): AttachmentStyle {
  return platform === "win32" ? "windows" : "posix";
}

/**
 * Serves the attachment upload RPCs on `server`. The returned cleanup deletes every stored file.
 */
export function registerAttachments(server: PluginServerContext): PluginCleanup {
  const store = new AttachmentStore();
  const style = platformStyle();

  server.handle(attachmentBegin, async ({ name, mime, size }) => ({
    uploadId: await store.begin(name, mime, size),
  }));
  server.handle(attachmentChunk, async (frame) => {
    const decoded = decodeChunkFrame(frame);
    if (!decoded) throw new Error("Malformed chunk.");
    return { received: await store.chunk(decoded.uploadId, decoded.index, decoded.payload) };
  });
  server.handle(
    attachmentFinish,
    async ({ uploadId, chunks }): Promise<AttachmentResult> => {
      const saved = await store.finish(uploadId, chunks);
      return { path: saved.path, style };
    },
  );
  server.handle(attachmentAbort, async ({ uploadId }) => ({ ok: await store.abort(uploadId) }));

  return () => store.dispose();
}
