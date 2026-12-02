import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Attachment upload contract: images pasted and files dropped into the terminal travel to the
 * daemon host, which saves them privately and returns an absolute path for the prompt.
 *
 * Binary payloads must be a top-level `Uint8Array`, so a chunk is one frame:
 * `[16 bytes upload id][4 bytes chunk index, big endian][payload]`. An upload is
 * `begin` -> `chunk` x N (in order) -> `finish`; `abort` discards it.
 */

const MiB = 1024 * 1024;

/** Largest file the host keeps. */
export const ATTACHMENT_MAX_FILE_BYTES = 24 * MiB;
/** Most files one paste or drop may carry. */
export const ATTACHMENT_MAX_FILES_PER_DROP = 8;
/** Payload bytes per `chunk` call. */
export const ATTACHMENT_CHUNK_BYTES = 1 * MiB;
/** Total bytes the host keeps; the oldest files go first. */
export const ATTACHMENT_QUOTA_BYTES = 128 * MiB;
/** A saved file is deleted this long after it was saved. */
export const ATTACHMENT_TTL_MS = 30 * 60 * 1000;

export const ATTACHMENT_ID_BYTES = 16;
export const ATTACHMENT_FRAME_HEADER_BYTES = ATTACHMENT_ID_BYTES + 4;

/** `windows` quotes for cmd and PowerShell; `posix` quotes for sh, bash and zsh. */
export const AttachmentStyleSchema = z.enum(["windows", "posix"]);
export type AttachmentStyle = z.infer<typeof AttachmentStyleSchema>;

export const AttachmentResultSchema = z.object({
  /** Absolute path of the saved file on the daemon host. */
  path: z.string(),
  /** Shell quoting style of the daemon host. */
  style: AttachmentStyleSchema,
});
export type AttachmentResult = z.infer<typeof AttachmentResultSchema>;

export const attachmentBegin = defineRpc({
  name: "ghostty.attachment.begin",
  input: z.object({
    name: z.string().max(1024),
    mime: z.string().max(255),
    size: z.number().int().min(1).max(ATTACHMENT_MAX_FILE_BYTES),
  }),
  output: z.object({ uploadId: z.string().length(ATTACHMENT_ID_BYTES * 2) }),
});

export const attachmentChunk = defineRpc({
  name: "ghostty.attachment.chunk",
  input: z.instanceof(Uint8Array),
  output: z.object({ received: z.number().int().min(0) }),
});

export const attachmentFinish = defineRpc({
  name: "ghostty.attachment.finish",
  input: z.object({
    uploadId: z.string().length(ATTACHMENT_ID_BYTES * 2),
    /** Number of chunks sent; the host checks it against what arrived. */
    chunks: z.number().int().min(1),
  }),
  output: AttachmentResultSchema,
});

export const attachmentAbort = defineRpc({
  name: "ghostty.attachment.abort",
  input: z.object({ uploadId: z.string().length(ATTACHMENT_ID_BYTES * 2) }),
  output: z.object({ ok: z.boolean() }),
});

export function encodeChunkFrame(uploadId: string, index: number, payload: Uint8Array): Uint8Array {
  const id = hexToBytes(uploadId);
  if (!id) throw new Error("Invalid upload id.");
  const frame = new Uint8Array(ATTACHMENT_FRAME_HEADER_BYTES + payload.byteLength);
  frame.set(id, 0);
  new DataView(frame.buffer).setUint32(ATTACHMENT_ID_BYTES, index, false);
  frame.set(payload, ATTACHMENT_FRAME_HEADER_BYTES);
  return frame;
}

/** The payload is a view into `frame`, not a copy. `null` when the frame is too short. */
export function decodeChunkFrame(
  frame: Uint8Array,
): { uploadId: string; index: number; payload: Uint8Array } | null {
  if (frame.byteLength <= ATTACHMENT_FRAME_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  return {
    uploadId: bytesToHex(frame.subarray(0, ATTACHMENT_ID_BYTES)),
    index: view.getUint32(ATTACHMENT_ID_BYTES, false),
    payload: frame.subarray(ATTACHMENT_FRAME_HEADER_BYTES),
  };
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length !== ATTACHMENT_ID_BYTES * 2) return null;
  const bytes = new Uint8Array(ATTACHMENT_ID_BYTES);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** The four calls an upload needs. The panel builds them from `useRpc`. */
export interface AttachmentTransport {
  begin(input: { name: string; mime: string; size: number }): Promise<{ uploadId: string }>;
  chunk(frame: Uint8Array): Promise<{ received: number }>;
  finish(input: { uploadId: string; chunks: number }): Promise<AttachmentResult>;
  abort(input: { uploadId: string }): Promise<{ ok: boolean }>;
}

/** Sends `bytes` in order; on failure asks the host to discard the partial upload, then rethrows. */
export async function uploadAttachment(
  transport: AttachmentTransport,
  name: string,
  mime: string,
  bytes: Uint8Array,
  chunkBytes: number = ATTACHMENT_CHUNK_BYTES,
): Promise<AttachmentResult> {
  const { uploadId } = await transport.begin({ name, mime, size: bytes.byteLength });
  try {
    let chunks = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      const payload = bytes.subarray(offset, Math.min(offset + chunkBytes, bytes.byteLength));
      await transport.chunk(encodeChunkFrame(uploadId, chunks, payload));
      chunks += 1;
    }
    return await transport.finish({ uploadId, chunks });
  } catch (error) {
    await transport.abort({ uploadId }).catch(() => undefined);
    throw error;
  }
}

const POSIX_SAFE = /^[A-Za-z0-9_\-.,:@%+=/]+$/;
const WINDOWS_SAFE = /^[A-Za-z0-9_\-.,:@%+=/\\]+$/;

/**
 * Quotes one path for the daemon's shell. POSIX uses single quotes (`'` becomes `'\''`). Windows
 * uses double quotes, which cmd and PowerShell both read as one literal word; a path with `$` or a
 * backtick would expand inside PowerShell double quotes, so it gets PowerShell single quotes instead.
 */
export function quotePath(path: string, style: AttachmentStyle): string {
  if (style === "posix") {
    return POSIX_SAFE.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
  }
  if (WINDOWS_SAFE.test(path)) return path;
  if (/[$`]/.test(path)) return `'${path.replace(/'/g, "''")}'`;
  return `"${path}"`;
}

/** Space-separated quoted paths with one trailing space, ready to paste at a prompt. */
export function formatPastedPaths(paths: readonly string[], style: AttachmentStyle): string {
  return `${paths.map((path) => quotePath(path, style)).join(" ")} `;
}

/**
 * Whether a paste carrying files should upload them instead of pasting text. Files alone upload.
 * Files plus text keep the text (a spreadsheet cell copies as text and a picture) unless the text
 * only names the files (a file copied in Finder also puts its name on the clipboard).
 */
export function shouldUploadPaste(text: string, files: readonly { name: string }[]): boolean {
  if (files.length === 0) return false;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) return true;
  return lines.every((line) => files.some((file) => file.name === line));
}
