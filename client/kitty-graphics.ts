// Client-side Kitty Graphics Protocol (APC `\x1b_G...;\x1b\\`) support layered over
// ghostty-webgpu. Handles capability queries (`a=q`), chunked PNG/RGBA/RGB transmission
// (`a=t`, `a=T`, `m=1`/`m=0`), placements (`a=p`), deletion (`a=d`), and scrollback-anchored
// image rendering inside the terminal overlay.

const APC_START = "\x1b_G";
const APC_END = "\x1b\\";
const MAX_CARRY_CHARS = 8 * 1024 * 1024;
const MAX_IMAGES = 64;
const MAX_PLACEMENTS = 128;

export interface KittyGeometry {
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  cursorX: number;
  cursorY: number;
  /** 0-based absolute row currently at the top of the viewport. */
  viewportTopRow: number;
  /** Number of scrollback rows above the live screen. */
  scrollbackRows: number;
}

export interface KittyImageElement {
  style: Record<string, string>;
  src?: string;
  alt?: string;
}

export interface KittyOverlayHost {
  createImage(): KittyImageElement;
  append(el: KittyImageElement): void;
  remove(el: KittyImageElement): void;
  decodeRawToPngDataUrl?(format: 24 | 32, width: number, height: number, bytes: Uint8Array): string | null;
}

export interface KittyCommand {
  params: Record<string, string>;
  payload: string;
}

interface StoredImage {
  id: number;
  dataUrl: string;
  pixelWidth?: number;
  pixelHeight?: number;
}

interface Placement {
  id: number;
  imageId: number;
  /** 0-based absolute buffer row (scrollback + screen row) where the top of the image sits. */
  absRow: number;
  col: number;
  cols: number;
  rows: number;
  zIndex: number;
  element: KittyImageElement;
}

interface PendingChunk {
  params: Record<string, string>;
  chunks: string[];
  totalLen: number;
}

/** Parses `k=v,k2=v2;base64` inside a Kitty Graphics APC sequence. */
export function parseKittyCommand(body: string): KittyCommand {
  const semi = body.indexOf(";");
  const header = semi >= 0 ? body.slice(0, semi) : body;
  const payload = semi >= 0 ? body.slice(semi + 1) : "";
  const params: Record<string, string> = {};
  if (header) {
    for (const part of header.split(",")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      params[part.slice(0, eq)] = part.slice(eq + 1);
    }
  }
  return { params, payload };
}

function decodeBase64Bytes(b64: string): Uint8Array | null {
  try {
    const clean = b64.replace(/\s+/g, "");
    if (typeof atob === "function") {
      const bin = atob(clean);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    const Buf = (globalThis as unknown as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
    if (Buf) return new Uint8Array(Buf.from(clean, "base64"));
    return null;
  } catch {
    return null;
  }
}

/** Reads width/height from a PNG IHDR header when present. */
function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

export interface KittyGraphicsController {
  /**
   * Extracts Kitty Graphics APC sequences from incoming PTY text/bytes and returns the cleaned
   * text to pass to the VT emulator (plus any newline cursor advances needed for displayed images).
   */
  processText(text: string): string;
  /** Repositions or hides all placed images according to the latest terminal scroll & cell metrics. */
  render(): void;
  /** Removes all stored images and placements (called on terminal reset). */
  clear(): void;
  dispose(): void;
}

export function createKittyGraphics(options: {
  host: KittyOverlayHost;
  getGeometry(): KittyGeometry | null;
  onReply(data: string): void;
  /** Optional hook to flush text preceding an APC sequence so cursor geometry is current. */
  onPlainText?(text: string): void;
}): KittyGraphicsController {
  const images = new Map<number, StoredImage>();
  const placements: Placement[] = [];
  let nextAutoId = 1;
  let nextPlacementId = 1;
  let carry = "";
  let pending: PendingChunk | null = null;
  let disposed = false;

  const reply = (params: Record<string, string>, message: string, isError = false) => {
    const quiet = Number(params.q ?? "0");
    if (quiet >= 2) return;
    if (quiet === 1 && !isError) return;
    const idPart = params.i ? `i=${params.i}` : "";
    const pPart = params.p ? `${idPart ? "," : ""}p=${params.p}` : "";
    const meta = `${idPart}${pPart}`;
    if (!meta && !isError) return;
    options.onReply(`\x1b_G${meta};${message}\x1b\\`);
  };

  const removePlacementAt = (index: number) => {
    const [removed] = placements.splice(index, 1);
    if (removed) options.host.remove(removed.element);
  };

  const deletePlacements = (params: Record<string, string>) => {
    const mode = params.d ?? "a";
    const freeImages = mode === mode.toUpperCase();
    const kind = mode.toLowerCase();

    if (kind === "a") {
      while (placements.length > 0) removePlacementAt(placements.length - 1);
      if (freeImages) images.clear();
      return;
    }
    if (kind === "i") {
      const targetId = Number(params.i ?? "0");
      const targetPlacement = params.p ? Number(params.p) : null;
      for (let i = placements.length - 1; i >= 0; i--) {
        if (placements[i].imageId !== targetId) continue;
        if (targetPlacement !== null && placements[i].id !== targetPlacement) continue;
        removePlacementAt(i);
      }
      if (freeImages && targetId > 0) images.delete(targetId);
      return;
    }
    if (kind === "c") {
      const geom = options.getGeometry();
      if (!geom) return;
      const curAbsRow = geom.scrollbackRows + geom.cursorY;
      for (let i = placements.length - 1; i >= 0; i--) {
        const p = placements[i];
        if (
          curAbsRow >= p.absRow &&
          curAbsRow < p.absRow + p.rows &&
          geom.cursorX >= p.col &&
          geom.cursorX < p.col + p.cols
        ) {
          removePlacementAt(i);
        }
      }
    }
  };

  const storeImage = (params: Record<string, string>, payload: string): StoredImage | null => {
    const format = Number(params.f ?? "32");
    const medium = params.t ?? "d";
    if (medium !== "d") return null; // Only direct inline base64 transmission is safe in browser.
    const cleanB64 = payload.replace(/\s+/g, "");
    if (!cleanB64) return null;

    let dataUrl: string | null = null;
    let pixelWidth = params.s ? Number(params.s) : undefined;
    let pixelHeight = params.v ? Number(params.v) : undefined;

    if (format === 100) {
      dataUrl = `data:image/png;base64,${cleanB64}`;
      const bytes = decodeBase64Bytes(cleanB64);
      const dims = bytes ? pngDimensions(bytes) : null;
      if (dims) {
        pixelWidth = dims.width;
        pixelHeight = dims.height;
      }
    } else if (format === 32 || format === 24) {
      if (!pixelWidth || !pixelHeight || pixelWidth <= 0 || pixelHeight <= 0) return null;
      const bytes = decodeBase64Bytes(cleanB64);
      if (!bytes) return null;
      dataUrl = options.host.decodeRawToPngDataUrl?.(format, pixelWidth, pixelHeight, bytes) ?? null;
    }

    if (!dataUrl) return null;
    const requestedId = params.i ? Number(params.i) : 0;
    const id = requestedId > 0 ? requestedId : nextAutoId++;
    if (requestedId >= nextAutoId) nextAutoId = requestedId + 1;

    const stored: StoredImage = { id, dataUrl, pixelWidth, pixelHeight };
    if (images.size >= MAX_IMAGES && !images.has(id)) {
      const oldest = images.keys().next().value;
      if (oldest !== undefined) images.delete(oldest);
    }
    images.set(id, stored);
    return stored;
  };

  const placeImage = (image: StoredImage, params: Record<string, string>): string => {
    const geom = options.getGeometry();
    if (!geom || geom.cellWidth <= 0 || geom.cellHeight <= 0) return "";

    const reqCols = params.c ? Number(params.c) : 0;
    const reqRows = params.r ? Number(params.r) : 0;
    let cols = reqCols;
    let rows = reqRows;

    if (cols <= 0 && rows <= 0) {
      const pw = image.pixelWidth ?? geom.cellWidth * 20;
      const ph = image.pixelHeight ?? geom.cellHeight * 10;
      cols = Math.max(1, Math.min(geom.columns - geom.cursorX, Math.ceil(pw / geom.cellWidth)));
      rows = Math.max(1, Math.min(geom.rows, Math.ceil(ph / geom.cellHeight)));
    } else if (cols > 0 && rows <= 0 && image.pixelWidth && image.pixelHeight) {
      const pxW = cols * geom.cellWidth;
      rows = Math.max(1, Math.ceil(((pxW * image.pixelHeight) / image.pixelWidth) / geom.cellHeight));
    } else if (rows > 0 && cols <= 0 && image.pixelWidth && image.pixelHeight) {
      const pxH = rows * geom.cellHeight;
      cols = Math.max(1, Math.ceil(((pxH * image.pixelWidth) / image.pixelHeight) / geom.cellWidth));
    }
    cols = Math.max(1, cols || 1);
    rows = Math.max(1, rows || 1);

    const element = options.host.createImage();
    element.src = image.dataUrl;
    element.alt = "";
    Object.assign(element.style, {
      position: "absolute",
      pointerEvents: "none",
      objectFit: "contain",
      objectPosition: "left top",
      imageRendering: "auto",
    });
    options.host.append(element);

    const placement: Placement = {
      id: params.p ? Number(params.p) : nextPlacementId++,
      imageId: image.id,
      absRow: geom.scrollbackRows + geom.cursorY,
      col: geom.cursorX,
      cols,
      rows,
      zIndex: params.z ? Number(params.z) : 0,
      element,
    };
    if (placements.length >= MAX_PLACEMENTS) removePlacementAt(0);
    placements.push(placement);
    render();

    // Unless C=1 (do not move cursor), advance cursor down `rows` lines so subsequent text prints below.
    if (params.C === "1") return "";
    return "\r\n".repeat(rows);
  };

  const handleCompleteCommand = (params: Record<string, string>, payload: string): string => {
    const action = params.a ?? "t";
    if (action === "q") {
      reply(params, "OK");
      return "";
    }
    if (action === "d") {
      deletePlacements(params);
      return "";
    }
    if (action === "t" || action === "T") {
      const stored = storeImage(params, payload);
      if (!stored) {
        reply(params, "EINVAL:unsupported image format or medium", true);
        return "";
      }
      reply({ ...params, i: String(stored.id) }, "OK");
      if (action === "T") return placeImage(stored, params);
      return "";
    }
    if (action === "p") {
      const id = Number(params.i ?? "0");
      const stored = images.get(id);
      if (!stored) {
        reply(params, "ENOENT:image not found", true);
        return "";
      }
      reply(params, "OK");
      return placeImage(stored, params);
    }
    return "";
  };

  const dispatchApc = (body: string): string => {
    const { params, payload } = parseKittyCommand(body);
    const more = params.m === "1";

    if (pending) {
      pending.chunks.push(payload);
      pending.totalLen += payload.length;
      if (more && pending.totalLen < MAX_CARRY_CHARS) return "";
      const finished = pending;
      pending = null;
      return handleCompleteCommand(finished.params, finished.chunks.join(""));
    }

    if (more) {
      pending = { params, chunks: [payload], totalLen: payload.length };
      return "";
    }
    return handleCompleteCommand(params, payload);
  };

  const processText = (input: string): string => {
    if (disposed) return input;
    if (!carry && !input.includes(APC_START) && !input.endsWith("\x1b") && !input.endsWith("\x1b_")) {
      return input;
    }
    const data = carry + input;
    carry = "";
    let out = "";
    let cursor = 0;

    while (cursor < data.length) {
      const start = data.indexOf(APC_START, cursor);
      if (start < 0) {
        // Keep trailing partial `\x1b` or `\x1b_` across chunks.
        if (data.endsWith("\x1b_")) {
          out += data.slice(cursor, data.length - 2);
          carry = "\x1b_";
        } else if (data.endsWith("\x1b")) {
          out += data.slice(cursor, data.length - 1);
          carry = "\x1b";
        } else {
          out += data.slice(cursor);
        }
        break;
      }

      if (start > cursor) out += data.slice(cursor, start);
      if (out && options.onPlainText) {
        options.onPlainText(out);
        out = "";
      }
      const bodyStart = start + APC_START.length;
      const end = data.indexOf(APC_END, bodyStart);
      if (end < 0) {
        if (data.length - start <= MAX_CARRY_CHARS) carry = data.slice(start);
        break;
      }

      const body = data.slice(bodyStart, end);
      out += dispatchApc(body);
      cursor = end + APC_END.length;
    }

    return out;
  };

  const render = () => {
    if (disposed || placements.length === 0) return;
    const geom = options.getGeometry();
    if (!geom || geom.cellWidth <= 0 || geom.cellHeight <= 0) return;

    const topRow = geom.viewportTopRow;
    const bottomRow = topRow + geom.rows;
    for (const placement of placements) {
      const visible = placement.absRow + placement.rows > topRow && placement.absRow < bottomRow;
      if (!visible) {
        placement.element.style.display = "none";
        continue;
      }
      Object.assign(placement.element.style, {
        display: "block",
        left: `${placement.col * geom.cellWidth}px`,
        top: `${(placement.absRow - topRow) * geom.cellHeight}px`,
        width: `${placement.cols * geom.cellWidth}px`,
        height: `${placement.rows * geom.cellHeight}px`,
        zIndex: String(placement.zIndex),
      });
    }
  };

  const clear = () => {
    carry = "";
    pending = null;
    while (placements.length > 0) removePlacementAt(placements.length - 1);
    images.clear();
  };

  return {
    processText,
    render,
    clear,
    dispose() {
      disposed = true;
      clear();
    },
  };
}
