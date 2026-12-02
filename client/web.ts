import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import type * as GhosttyWebGpu from "ghostty-webgpu";
import type {
  GhosttyRuntime,
  LinkProvider,
  ProvidedLink,
  RgbColor,
  Terminal,
  TerminalColorScheme,
  TerminalTheme,
} from "ghostty-webgpu";
import { createResolveCache, findFileCandidates, type ResolvedFile } from "./file-links";
import { type TerminalFontConfig, terminalFontKey } from "./fonts";
import { getBridgeWasmBytes, getCanvasComposeDataUrl, getGhosttyWasmBytes } from "./ghostty-wasm-assets";
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_FILES_PER_DROP,
  type AttachmentResult,
  formatPastedPaths,
  shouldUploadPaste,
} from "../shared/attachments";
import { createKittyGraphics, type KittyGeometry, type KittyImageElement } from "./kitty-graphics";
import {
  createFinder,
  type Finder,
  type FindOptions,
  type FindSource,
  type FindStatus,
} from "./terminal-find";

// This plugin typechecks without the DOM library. Declare only what this module uses.
interface DomElement {
  style: Record<string, string>;
  src?: string;
  alt?: string;
  width?: number;
  height?: number;
  appendChild(child: DomElement): unknown;
  removeChild(child: DomElement): unknown;
  addEventListener(type: string, listener: () => void, capture?: boolean): void;
  removeEventListener(type: string, listener: () => void, capture?: boolean): void;
  getContext?(kind: "2d"): Canvas2DLike | null;
  toDataURL?(type?: string): string;
}

interface Canvas2DLike {
  createImageData(w: number, h: number): { data: Uint8ClampedArray };
  putImageData(img: { data: Uint8ClampedArray }, dx: number, dy: number): void;
}

interface DomGlobals {
  document: {
    createElement(tag: string): DomElement;
    fonts?: { ready?: Promise<unknown> };
  };
  ResizeObserver: new (callback: () => void) => {
    observe(element: DomElement): void;
    disconnect(): void;
  };
  requestAnimationFrame(callback: () => void): number;
  cancelAnimationFrame(handle: number): void;
  performance: { now(): number };
}

interface ModifierKeys {
  ctrlKey: boolean;
  metaKey: boolean;
}

interface KeyEventLike extends ModifierKeys {
  code: string;
  shiftKey: boolean;
  altKey: boolean;
}

interface FileLike {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface TransferLike {
  files?: ArrayLike<FileLike>;
  items?: ArrayLike<{ kind: string; getAsFile(): FileLike | null }>;
  types?: ArrayLike<string>;
  dropEffect?: string;
  getData?(type: string): string;
}

interface TransferEvent {
  clipboardData?: TransferLike | null;
  dataTransfer?: TransferLike | null;
  preventDefault(): void;
  stopPropagation(): void;
}

interface TransferTarget {
  addEventListener(type: string, listener: (event: TransferEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: TransferEvent) => void, capture?: boolean): void;
}

/** Files a paste or drop carries. Browsers fill `files` or only `items`, so read both. */
function filesOf(transfer: TransferLike): FileLike[] {
  if (transfer.files && transfer.files.length > 0) return Array.from(transfer.files);
  const found: FileLike[] = [];
  for (const item of Array.from(transfer.items ?? [])) {
    const file = item.kind === "file" ? item.getAsFile() : null;
    if (file) found.push(file);
  }
  return found;
}

type PanelTheme = PluginWorkspacePanelProps["theme"];

export interface MountTerminalOptions {
  /** The View's host element. On web, React Native hands out the DOM node. */
  parent: unknown;
  theme: PanelTheme;
  font: TerminalFontConfig;
  /** `immediate` paints writes before the next display frame; `frame` syncs painting to refresh. */
  presentation: "immediate" | "frame";
  /** Keyboard input and emulator replies, already encoded (bracketed paste included). */
  onData(data: string): void;
  onResize(cols: number, rows: number): void;
  onExternalLink(url: string): void;
  /** Looks a printed path up on the daemon host; null when no such file exists. */
  resolveFile(candidate: string): Promise<ResolvedFile | null>;
  /** The user opened a file link. `beside` asks for the side pane. */
  onOpenFile(file: ResolvedFile, beside: boolean): void;
  /** Ctrl+F or Cmd+F in the terminal. */
  onFindRequest(): void;
  onFindStatus(status: FindStatus): void;
  /** Saves a pasted or dropped file on the daemon host; resolves with its path there. */
  uploadFile(name: string, mime: string, bytes: Uint8Array): Promise<AttachmentResult>;
  /** An attachment could not be uploaded. `message` is ready to show the user. */
  onAttachmentError(message: string): void;
}

export interface GhosttyTerminalHandle {
  readonly cols: number;
  readonly rows: number;
  readonly backend: string;
  write(data: Uint8Array | string): void;
  /** Clears the screen, scrollback and modes. Used before a scrollback replay. */
  reset(): void;
  /** Applies theme colors live without remounting the terminal. */
  setTheme(theme: PanelTheme): void;
  /** Applies font family, size, and line height changes live without remounting. */
  setFont(font: TerminalFontConfig): void;
  focus(): void;
  fit(): void;
  dispose(): void;
  hasSelection(): boolean;
  copySelection(): Promise<boolean>;
  /** Pastes as the emulator does: wrapped in bracketed-paste markers when the shell asked for them. */
  paste(text: string): void;
  /** Starts or restarts a search; results arrive through `onFindStatus` and as highlights. */
  find(query: string, options: FindOptions): void;
  findNext(): void;
  findPrevious(): void;
  clearFind(): void;
}

const SCROLLBACK_BYTES = 32 * 1024 * 1024;
const SCROLLBACK_LINES = 20_000;
const HOST_PADDING_PX = 4;
const HOST_PADDING = `${HOST_PADDING_PX}px`;
// Clears the screen, the scrollback and every mode (alternate screen, bracketed paste, mouse).
const RESET_SEQUENCE = "\x1bc\x1b[3J\x1b[2J\x1b[H";
const WRITE_SLICE_BYTES = 128 * 1024;
const DRAIN_BUDGET_MS = 8;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;
const FIND_REFRESH_MS = 200;
const RESOLVE_TTL_MS = 5000;

function sizeOf(data: Uint8Array | string): number {
  return typeof data === "string" ? data.length : data.byteLength;
}

const DARK_ANSI_16: readonly RgbColor[] = [
  { r: 0x00, g: 0x00, b: 0x00 }, // black
  { r: 0xcd, g: 0x31, b: 0x31 }, // red
  { r: 0x0d, g: 0xbc, b: 0x79 }, // green
  { r: 0xe5, g: 0xe5, b: 0x10 }, // yellow
  { r: 0x24, g: 0x72, b: 0xc8 }, // blue
  { r: 0xbc, g: 0x3f, b: 0xbc }, // magenta
  { r: 0x11, g: 0xa8, b: 0xcd }, // cyan
  { r: 0xe5, g: 0xe5, b: 0xe5 }, // white
  { r: 0x66, g: 0x66, b: 0x66 }, // brightBlack
  { r: 0xf1, g: 0x4c, b: 0x4c }, // brightRed
  { r: 0x23, g: 0xd1, b: 0x8b }, // brightGreen
  { r: 0xf5, g: 0xf5, b: 0x43 }, // brightYellow
  { r: 0x3b, g: 0x8e, b: 0xea }, // brightBlue
  { r: 0xd6, g: 0x70, b: 0xd6 }, // brightMagenta
  { r: 0x29, g: 0xb8, b: 0xdb }, // brightCyan
  { r: 0xff, g: 0xff, b: 0xff }, // brightWhite
];

const LIGHT_ANSI_16: readonly RgbColor[] = [
  { r: 0x00, g: 0x00, b: 0x00 }, // black
  { r: 0xcd, g: 0x31, b: 0x31 }, // red
  { r: 0x00, g: 0x80, b: 0x00 }, // green
  { r: 0x94, g: 0x98, b: 0x00 }, // yellow
  { r: 0x04, g: 0x51, b: 0xa5 }, // blue
  { r: 0xbc, g: 0x05, b: 0xbc }, // magenta
  { r: 0x05, g: 0x98, b: 0xbc }, // cyan
  { r: 0x55, g: 0x55, b: 0x55 }, // white
  { r: 0x66, g: 0x66, b: 0x66 }, // brightBlack
  { r: 0xcd, g: 0x31, b: 0x31 }, // brightRed
  { r: 0x14, g: 0xce, b: 0x14 }, // brightGreen
  { r: 0xb5, g: 0xba, b: 0x00 }, // brightYellow
  { r: 0x04, g: 0x51, b: 0xa5 }, // brightBlue
  { r: 0xbc, g: 0x05, b: 0xbc }, // brightMagenta
  { r: 0x05, g: 0x98, b: 0xbc }, // brightCyan
  { r: 0xa5, g: 0xa5, b: 0xa5 }, // brightWhite
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function buildPalette256(base16: readonly RgbColor[], muted?: RgbColor): RgbColor[] {
  const palette: RgbColor[] = base16.map((color, index) => (index === 8 && muted ? muted : color));
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        palette.push({ r: CUBE_LEVELS[r], g: CUBE_LEVELS[g], b: CUBE_LEVELS[b] });
      }
    }
  }
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    palette.push({ r: v, g: v, b: v });
  }
  return palette;
}

function parseRgb(color: string): RgbColor | undefined {
  const value = color.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      return {
        r: Number.parseInt(digits[0] + digits[0], 16),
        g: Number.parseInt(digits[1] + digits[1], 16),
        b: Number.parseInt(digits[2] + digits[2], 16),
      };
    }
    if (digits.length === 6 || digits.length === 8) {
      return {
        r: Number.parseInt(digits.slice(0, 2), 16),
        g: Number.parseInt(digits.slice(2, 4), 16),
        b: Number.parseInt(digits.slice(4, 6), 16),
      };
    }
    return undefined;
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(value);
  if (!rgb) return undefined;
  return {
    r: Math.min(255, Number(rgb[1])),
    g: Math.min(255, Number(rgb[2])),
    b: Math.min(255, Number(rgb[3])),
  };
}

function rgbToHex(color: RgbColor): string {
  const ch = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${ch(color.r)}${ch(color.g)}${ch(color.b)}`;
}

function isDarkColor(color: RgbColor): boolean {
  return 0.299 * color.r + 0.587 * color.g + 0.114 * color.b < 128;
}

export interface ResolvedTerminalTheme {
  colorScheme: TerminalColorScheme;
  theme: TerminalTheme;
  backgroundHex: string;
  foregroundHex: string;
  selectionBgHex: string;
}

/** Converts Paseo's theme tokens into a full 256-color ghostty-webgpu TerminalTheme. */
export function toTerminalTheme(panelTheme: PanelTheme): ResolvedTerminalTheme {
  const { colors } = panelTheme;
  const background = parseRgb(colors.surface0) ?? { r: 0x1e, g: 0x1e, b: 0x1e };
  const dark = isDarkColor(background);
  const foreground =
    parseRgb(colors.foreground) ?? (dark ? { r: 0xd4, g: 0xd4, b: 0xd4 } : { r: 0x1e, g: 0x1e, b: 0x1e });
  const muted = parseRgb(colors.foregroundMuted);
  const selectionBackground =
    parseRgb(colors.accent) ?? (dark ? { r: 0x26, g: 0x4f, b: 0x78 } : { r: 0xad, g: 0xd6, b: 0xff });
  const selectionForeground = parseRgb(colors.accentForeground) ?? foreground;
  return {
    colorScheme: dark ? "dark" : "light",
    theme: {
      background,
      foreground,
      cursor: foreground,
      cursorText: background,
      minimumContrast: 1,
      selectionBackground,
      selectionForeground,
      palette: buildPalette256(dark ? DARK_ANSI_16 : LIGHT_ANSI_16, muted),
    },
    backgroundHex: rgbToHex(background),
    foregroundHex: rgbToHex(foreground),
    selectionBgHex: rgbToHex(selectionBackground),
  };
}

/** Stable key for comparing resolved terminal colors so unchanged themes skip `setTheme`. */
export function terminalThemeKey(theme: PanelTheme): string {
  const resolved = toTerminalTheme(theme);
  return `${resolved.colorScheme}|${resolved.backgroundHex}|${resolved.foregroundHex}|${resolved.selectionBgHex}|${theme.colors.foregroundMuted}`;
}

type GhosttyWebGpuModule = typeof GhosttyWebGpu;

function loadGhosttyWebGpu(): GhosttyWebGpuModule {
  return require("ghostty-webgpu") as GhosttyWebGpuModule;
}

let sharedRuntimePromise: Promise<GhosttyRuntime> | null = null;

/** Shares one compiled libghostty-vt WASM runtime across all Ghostty tabs (safe on dispose). */
function getSharedRuntime(mod: GhosttyWebGpuModule): Promise<GhosttyRuntime> {
  if (!sharedRuntimePromise) {
    sharedRuntimePromise = mod.GhosttyRuntime.create({
      wasm: getGhosttyWasmBytes(),
      bridge: getBridgeWasmBytes(),
    }).catch((error) => {
      sharedRuntimePromise = null;
      throw error;
    });
  }
  return sharedRuntimePromise;
}

/** Fast byte check for `\x1b_G` (or a trailing `\x1b` / `\x1b_` split across chunks). */
function containsKittyApcBytes(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  for (let i = 0; i + 2 < len; i++) {
    if (bytes[i] === 0x1b && bytes[i + 1] === 0x5f && bytes[i + 2] === 0x47) return true;
  }
  if (len >= 1 && bytes[len - 1] === 0x1b) return true;
  if (len >= 2 && bytes[len - 2] === 0x1b && bytes[len - 1] === 0x5f) return true;
  return false;
}

/** DOM code stays here; native never evaluates ghostty-webgpu. */
export async function mountTerminal(options: MountTerminalOptions): Promise<GhosttyTerminalHandle> {
  const ghostty = loadGhosttyWebGpu();
  const runtime = await getSharedRuntime(ghostty);
  const dom = globalThis as unknown as DomGlobals;
  const parent = options.parent as DomElement | null;
  if (!parent) throw new Error("The terminal panel has no element to mount into.");

  let resolvedTheme = toTerminalTheme(options.theme);
  let currentThemeKey = terminalThemeKey(options.theme);
  let currentFontKey = terminalFontKey(options.font);

  const host = dom.document.createElement("div");
  Object.assign(host.style, {
    position: "absolute",
    top: "0",
    right: "0",
    bottom: "0",
    left: "0",
    boxSizing: "border-box",
    overflow: "hidden",
    backgroundColor: resolvedTheme.backgroundHex,
  });
  parent.appendChild(host);

  const terminal: Terminal = await ghostty.Terminal.create({
    runtime: { kind: "borrowed", runtime },
    rendererMode: "auto",
    presentation: options.presentation,
    compositorAsset: getCanvasComposeDataUrl(),
    ligatures: options.font.fontLigatures,
    padding: HOST_PADDING_PX,
    copySelection: async (text) => {
      await copyText(text);
    },
    links: {
      activateUri: (uri) => {
        options.onExternalLink(uri);
      },
    },
    appearance: {
      colorScheme: resolvedTheme.colorScheme,
      theme: resolvedTheme.theme,
      cursor: { style: "block", blink: true },
      font: {
        family: options.font.fontFamily,
        size: options.font.fontSize,
        lineHeight: options.font.lineHeight,
      },
      scrollbackByteLimit: SCROLLBACK_BYTES,
      scrollbackLimit: SCROLLBACK_LINES,
    },
  });

  try {
    await terminal.open(host as never);
  } catch (error) {
    terminal.dispose();
    parent.removeChild(host);
    throw error;
  }

  let disposed = false;
  let findTimer: ReturnType<typeof setTimeout> | undefined;
  let trapReported = false;
  let kittyActive = false;

  const decoder = new TextDecoder("utf-8");

  // Shared non-interactive overlay layer for Find highlights and Kitty Graphics inline images.
  const overlay = dom.document.createElement("div");
  Object.assign(overlay.style, {
    position: "absolute",
    left: HOST_PADDING,
    top: HOST_PADDING,
    right: HOST_PADDING,
    bottom: HOST_PADDING,
    pointerEvents: "none",
    overflow: "hidden",
  });
  host.appendChild(overlay);

  const boxes: DomElement[] = [];

  const getKittyGeometry = (): KittyGeometry | null => {
    if (disposed) return null;
    try {
      const g = terminal.geometry();
      const scrollbackRows = Math.max(0, g.scrollbar.total - g.scrollbar.length);
      return {
        columns: g.columns,
        rows: g.rows,
        cellWidth: g.cellWidth,
        cellHeight: g.cellHeight,
        cursorX: g.cursor.x,
        cursorY: g.cursor.y,
        viewportTopRow: g.scrollbar.offset,
        scrollbackRows,
      };
    } catch {
      return null;
    }
  };

  const decodeRawToPngDataUrl = (
    format: 24 | 32,
    width: number,
    height: number,
    bytes: Uint8Array,
  ): string | null => {
    const canvas = dom.document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext?.("2d");
    if (!ctx || !canvas.toDataURL) return null;
    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;
    if (format === 32) {
      dst.set(bytes.subarray(0, dst.length));
    } else {
      const pixels = Math.min(width * height, Math.floor(bytes.byteLength / 3));
      for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 3, d += 4) {
        dst[d] = bytes[s];
        dst[d + 1] = bytes[s + 1];
        dst[d + 2] = bytes[s + 2];
        dst[d + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL("image/png");
  };

  const kitty = createKittyGraphics({
    host: {
      createImage: () => dom.document.createElement("img") as KittyImageElement,
      append: (el) => overlay.appendChild(el as DomElement),
      remove: (el) => {
        try {
          overlay.removeChild(el as DomElement);
        } catch {
          // Already removed.
        }
      },
      decodeRawToPngDataUrl,
    },
    getGeometry: getKittyGeometry,
    onReply: (replyData) => options.onData(replyData),
    onPlainText: (text) => terminal.write(text),
  });

  /** Absolute rows currently visible in the viewport. */
  const visibleRows = (): [number, number] => {
    const g = terminal.geometry();
    return [g.scrollbar.offset, g.scrollbar.offset + g.rows - 1];
  };

  const drawFind = () => {
    if (disposed) return;
    let g;
    try {
      g = terminal.geometry();
    } catch {
      return;
    }
    const first = g.scrollbar.offset;
    const last = first + g.rows - 1;
    const segments = finder.active() ? finder.segments(first, last) : [];
    segments.forEach((segment, index) => {
      let box = boxes[index];
      if (!box) {
        box = dom.document.createElement("div");
        box.style.position = "absolute";
        box.style.boxSizing = "border-box";
        overlay.appendChild(box);
        boxes.push(box);
      }
      Object.assign(box.style, {
        display: "block",
        left: `${segment.column * g.cellWidth}px`,
        top: `${(segment.row - first) * g.cellHeight}px`,
        width: `${(segment.endColumn - segment.column) * g.cellWidth}px`,
        height: `${g.cellHeight}px`,
        backgroundColor: resolvedTheme.selectionBgHex,
        opacity: segment.current ? "0.8" : "0.35",
        outline: segment.current ? `1px solid ${resolvedTheme.foregroundHex}` : "none",
      });
    });
    for (let i = segments.length; i < boxes.length; i++) boxes[i].style.display = "none";
  };

  const findSource: FindSource = {
    scrollbackLength: () => {
      const g = terminal.geometry();
      return Math.max(0, g.scrollbar.total - g.scrollbar.length);
    },
    screenRows: () => terminal.geometry().rows,
    continuesAbove: (row) => {
      if (row <= 0) return false;
      const prev = terminal.readLines(row - 1, row, { trimRight: false })[0];
      return prev?.wrapped ?? false;
    },
    readRow(row, withColumns) {
      const line = terminal.readLines(row, row + 1, { trimRight: false })[0];
      if (!line) return null;
      if (!withColumns) return { text: line.text };

      const starts: number[] = [];
      const ends: number[] = [];
      const logical = terminal.readLogicalLine(row);
      if (logical) {
        // Project exact column spans for cells belonging to physical row `row`.
        let text = "";
        for (const cell of logical.cells) {
          if (cell.y !== row) continue;
          const piece = logical.text.slice(cell.textStart, cell.textEnd);
          text += piece;
          for (let u = 0; u < piece.length; u++) {
            starts.push(cell.x);
            ends.push(cell.x + cell.width);
          }
        }
        return { text, starts, ends };
      }

      for (let i = 0; i < line.text.length; i++) {
        starts.push(i);
        ends.push(i + 1);
      }
      return { text: line.text, starts, ends };
    },
  };

  const finder: Finder = createFinder(findSource, {
    schedule: (task) => {
      setTimeout(task, 0);
    },
    onStatus: options.onFindStatus,
    onMatches: drawFind,
    onReveal() {
      const rows = finder.currentRows();
      if (!rows) return;
      const [first, last] = visibleRows();
      if (rows.first >= first && rows.last <= last) return;
      const g = terminal.geometry();
      terminal.scrollToRow(Math.max(0, rows.first - Math.floor(g.rows / 2)));
    },
  });

  const outputChanged = () => {
    if (!finder.active() || findTimer !== undefined) return;
    findTimer = setTimeout(() => {
      findTimer = undefined;
      finder.refresh();
    }, FIND_REFRESH_MS);
  };

  // File links sit beside URL and OSC 8 links. Ctrl/Cmd+Click opens; Shift/Alt opens beside.
  const resolveFile = createResolveCache(options.resolveFile, RESOLVE_TTL_MS, () => Date.now());
  const linkProvider: LinkProvider<Event> = {
    async provideLinks(line) {
      const candidates = findFileCandidates(line.text);
      if (candidates.length === 0) return undefined;
      const resolved = await Promise.all(
        candidates.map(async (candidate): Promise<ProvidedLink<Event> | null> => {
          const file = await resolveFile(candidate.text);
          if (!file) return null;
          const start = line.startCellByTextBoundary[candidate.start];
          const end = line.endCellByTextBoundary[candidate.end];
          if (start === undefined || end === undefined) return null;
          return {
            text: candidate.text,
            range: { start, end },
            activate(event) {
              const keys = event as unknown as KeyEventLike;
              options.onOpenFile(file, Boolean(keys.shiftKey || keys.altKey));
            },
          };
        }),
      );
      const found = resolved.filter((item): item is ProvidedLink<Event> => item !== null);
      return found.length > 0 ? found : undefined;
    },
  };
  const linkReg = terminal.registerLinkProvider(linkProvider);

  // Intercept Ctrl+F / Cmd+F for Find and Ctrl+Shift+C / Cmd+C for copy.
  const inputConnection = terminal.connectInput((event) => {
    if (event.type !== "key" || !("event" in event)) return "pass";
    const key = event.event as unknown as KeyEventLike;
    if (key.code === "KeyF" && (key.ctrlKey || key.metaKey) && !key.shiftKey && !key.altKey) {
      options.onFindRequest();
      return "claim";
    }
    if (key.code !== "KeyC") return "pass";
    const chord = key.ctrlKey && key.shiftKey;
    if (!chord && !key.metaKey) return "pass";
    const sel = terminal.getSelection();
    if (sel) {
      void copyText(sel).catch(() => { });
      return "claim";
    }
    return chord ? "claim" : "pass";
  });

  const subscriptions = [
    terminal.onData((event) => {
      options.onData(decoder.decode(event.bytes, { stream: false }));
    }),
    terminal.onResize(({ cols, rows }) => {
      options.onResize(cols, rows);
      drawFind();
      kitty.render();
    }),
    terminal.on("scroll", () => {
      drawFind();
      kitty.render();
    }),
    terminal.onFrame(() => {
      kitty.render();
    }),
    terminal.on("error", ({ operation, cause }) => {
      console.error("[ghostty-webgpu] runtime error:", operation, cause);
    }),
  ];

  const emit = (data: Uint8Array | string) => {
    try {
      if (typeof data === "string") {
        if (kittyActive || data.includes("\x1b_G")) {
          kittyActive = true;
          const cleaned = kitty.processText(data);
          if (cleaned) terminal.write(cleaned);
        } else {
          terminal.write(data);
        }
      } else if (kittyActive || containsKittyApcBytes(data)) {
        kittyActive = true;
        const text = decoder.decode(data, { stream: true });
        const cleaned = kitty.processText(text);
        if (cleaned) terminal.write(cleaned);
      } else {
        terminal.write(data);
      }
    } catch (error) {
      if (!trapReported) {
        trapReported = true;
        console.error("ghostty-webgpu could not process terminal output", error);
      }
    }
    outputChanged();
  };

  // Large writes (scrollback replay) slice across frames to keep UI responsive.
  const pending: Array<Uint8Array | string> = [];
  let pendingBytes = 0;
  let drainFrame: number | undefined;
  const drain = () => {
    drainFrame = undefined;
    if (disposed) return;
    const start = dom.performance.now();
    while (pending.length > 0 && dom.performance.now() - start < DRAIN_BUDGET_MS) {
      const next = pending.shift() as Uint8Array | string;
      pendingBytes -= sizeOf(next);
      emit(next);
    }
    if (pending.length > 0) drainFrame = dom.requestAnimationFrame(drain);
  };
  const write = (data: Uint8Array | string) => {
    if (disposed) return;
    const size = sizeOf(data);
    if (pending.length === 0 && size <= WRITE_SLICE_BYTES) {
      emit(data);
      return;
    }
    if (typeof data === "string" || size <= WRITE_SLICE_BYTES) pending.push(data);
    else {
      for (let offset = 0; offset < size; offset += WRITE_SLICE_BYTES) {
        pending.push(data.subarray(offset, offset + WRITE_SLICE_BYTES));
      }
    }
    pendingBytes += size;
    if (pendingBytes > MAX_PENDING_BYTES) {
      while (pending.length > 0) emit(pending.shift() as Uint8Array | string);
      pendingBytes = 0;
    } else if (drainFrame === undefined) {
      drainFrame = dom.requestAnimationFrame(drain);
    }
  };

  const applyTheme = (nextPanelTheme: PanelTheme) => {
    if (disposed) return;
    const nextKey = terminalThemeKey(nextPanelTheme);
    if (nextKey === currentThemeKey) return;
    currentThemeKey = nextKey;
    resolvedTheme = toTerminalTheme(nextPanelTheme);
    host.style.backgroundColor = resolvedTheme.backgroundHex;
    terminal.setColorScheme(resolvedTheme.colorScheme);
    terminal.setTheme(resolvedTheme.theme);
    drawFind();
  };

  const applyFont = (nextFont: TerminalFontConfig) => {
    if (disposed) return;
    const nextKey = terminalFontKey(nextFont);
    if (nextKey === currentFontKey) return;
    currentFontKey = nextKey;
    terminal.setFont({
      family: nextFont.fontFamily,
      size: nextFont.fontSize,
      lineHeight: nextFont.lineHeight,
    });
    drawFind();
    kitty.render();
  };

  // Re-apply font metrics once web fonts finish loading so the glyph atlas stays crisp.
  void dom.document.fonts?.ready?.then(() => {
    if (disposed) return;
    terminal.clearTextureAtlas();
    terminal.setFont({
      family: options.font.fontFamily,
      size: options.font.fontSize,
      lineHeight: options.font.lineHeight,
    });
    drawFind();
    kitty.render();
  });

  const focus = () => {
    if (!disposed) terminal.focus();
  };
  host.addEventListener("mousedown", focus, true);
  focus();

  // Pasted images and dropped files upload to the daemon host; their paths go in as a paste, so
  // bracketed paste is honoured. Capture phase runs before ghostty's own paste handler, and a
  // paste without files falls through to it untouched.
  const transferTarget = host as unknown as TransferTarget;
  let uploads: Promise<void> = Promise.resolve();
  const attachFiles = async (files: FileLike[]) => {
    if (files.length > ATTACHMENT_MAX_FILES_PER_DROP) {
      options.onAttachmentError(`Too many files: attach at most ${ATTACHMENT_MAX_FILES_PER_DROP} at a time.`);
      return;
    }
    const saved: AttachmentResult[] = [];
    const failures: string[] = [];
    for (const file of files) {
      const label = file.name || "The file";
      if (file.size < 1) {
        failures.push(`${label} is empty or is a folder.`);
        continue;
      }
      if (file.size > ATTACHMENT_MAX_FILE_BYTES) {
        failures.push(`${label} is larger than ${ATTACHMENT_MAX_FILE_BYTES / (1024 * 1024)} MiB.`);
        continue;
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        saved.push(await options.uploadFile(file.name || "attachment", file.type, bytes));
      } catch (cause) {
        failures.push(`Could not attach ${label}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    if (!disposed && saved.length > 0) {
      terminal.paste(formatPastedPaths(saved.map((item) => item.path), saved[saved.length - 1].style));
    }
    if (failures.length > 0) options.onAttachmentError(failures.join(" "));
  };
  const enqueueFiles = (files: FileLike[]) => {
    uploads = uploads.then(() => attachFiles(files));
  };
  const onPaste = (event: TransferEvent) => {
    const transfer = event.clipboardData;
    if (!transfer || disposed) return;
    const files = filesOf(transfer);
    if (!shouldUploadPaste(transfer.getData?.("text/plain") ?? "", files)) return;
    event.preventDefault();
    event.stopPropagation();
    enqueueFiles(files);
  };
  const onDragOver = (event: TransferEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer || disposed || !Array.from(transfer.types ?? []).includes("Files")) return;
    event.preventDefault();
    transfer.dropEffect = "copy";
  };
  const onDrop = (event: TransferEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer || disposed) return;
    const files = filesOf(transfer);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    enqueueFiles(files);
    focus();
  };
  transferTarget.addEventListener("paste", onPaste, true);
  transferTarget.addEventListener("dragover", onDragOver, true);
  transferTarget.addEventListener("drop", onDrop, true);
  const removeAttachmentListeners = () => {
    transferTarget.removeEventListener("paste", onPaste, true);
    transferTarget.removeEventListener("dragover", onDragOver, true);
    transferTarget.removeEventListener("drop", onDrop, true);
  };

  return {
    get cols() {
      return terminal.geometry().columns;
    },
    get rows() {
      return terminal.geometry().rows;
    },
    get backend() {
      return terminal.diagnostics.rendererBackend ?? "unknown";
    },
    write,
    reset() {
      if (disposed) return;
      pending.length = 0;
      pendingBytes = 0;
      kittyActive = false;
      kitty.clear();
      terminal.reset();
      terminal.write(RESET_SEQUENCE);
      terminal.scrollToBottom();
    },
    setTheme: applyTheme,
    setFont: applyFont,
    focus,
    fit() {
      // ghostty-webgpu tracks container size via its built-in ResizeObserver; keep overlays synced.
      drawFind();
      kitty.render();
    },
    hasSelection: () => !disposed && Boolean(terminal.getSelection()),
    async copySelection() {
      const text = disposed ? "" : (terminal.getSelection() ?? "");
      if (!text) return false;
      await copyText(text);
      return true;
    },
    paste(text) {
      if (!disposed) terminal.paste(text);
    },
    find(query, findOptions) {
      if (!disposed) finder.search(query, findOptions);
    },
    findNext: () => finder.next(),
    findPrevious: () => finder.previous(),
    clearFind() {
      if (disposed) return;
      finder.clear();
      drawFind();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(findTimer);
      if (drainFrame !== undefined) dom.cancelAnimationFrame(drainFrame);
      pending.length = 0;
      kitty.dispose();
      host.removeEventListener("mousedown", focus, true);
      removeAttachmentListeners();
      linkReg.dispose();
      inputConnection.dispose();
      for (const subscription of subscriptions) subscription.dispose();
      terminal.dispose();
      parent.removeChild(host);
    },
  };
}
