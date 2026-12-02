/** Bytes of one OSC sequence (and of the carry between chunks) the tracker is willing to hold. */
const MAX_SEQUENCE_BYTES = 8192;
const MAX_PENDING_NOTIFICATIONS = 16;
const MAX_NOTIFICATION_TEXT = 4096;
const OSC_PREFIX = Buffer.from([0x1b, 0x5d]);

export interface OscEventCallbacks {
  /** `title` is empty when the sequence carries none (OSC 9). */
  onNotification?: (title: string, body: string) => void;
  onCommandFinished?: (exitCode: number, durationMs: number) => void;
  /** The window title or the OSC 133 command state changed. */
  onChange?: () => void;
}

interface PendingNotification {
  title: string;
  body: string;
}

function clip(text: string): string {
  return text.length > MAX_NOTIFICATION_TEXT ? text.slice(0, MAX_NOTIFICATION_TEXT) : text;
}

/**
 * Follows OSC sequences in a PTY byte stream (split across chunks, terminated by BEL or ST):
 * window titles (0, 2), shell integration prompt marks (133) and desktop notifications (9, 99, 777).
 */
export class OscEventTracker {
  title: string | null = null;
  commandRunning = false;
  commandStartedAt: number | null = null;
  /** Exit code of the last finished command, from OSC 133 `D`. */
  lastExitCode: number | null = null;
  private carry: Buffer | null = null;
  private readonly pending = new Map<string, PendingNotification>();

  constructor(private readonly callbacks: OscEventCallbacks = {}) {}

  feed(chunk: Uint8Array): void {
    const view = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const data = this.carry ? Buffer.concat([this.carry, view]) : view;
    this.carry = null;
    let from = 0;
    while (from < data.length) {
      const start = data.indexOf(OSC_PREFIX, from);
      if (start < 0) {
        // A lone ESC at the end may be the first byte of the next chunk's introducer.
        if (data[data.length - 1] === 0x1b && data.length - 1 >= from) this.carry = Buffer.from([0x1b]);
        return;
      }
      const bodyStart = start + OSC_PREFIX.length;
      const limit = Math.min(data.length, start + MAX_SEQUENCE_BYTES);
      let end = -1;
      let endLength = 0;
      let resume = -1;
      for (let i = bodyStart; i < limit; i++) {
        const byte = data[i];
        if (byte === 0x07) {
          end = i;
          endLength = 1;
          break;
        }
        if (byte === 0x1b) {
          if (i + 1 >= data.length) break; // The ST may be split across chunks.
          if (data[i + 1] === 0x5c) {
            end = i;
            endLength = 2;
          } else {
            resume = i; // Another escape sequence cancels this one.
          }
          break;
        }
      }
      if (end >= 0) {
        this.dispatch(data.toString("utf8", bodyStart, end));
        from = end + endLength;
      } else if (resume >= 0) {
        from = resume;
      } else if (limit === data.length) {
        this.carry = Buffer.from(data.subarray(start));
        return;
      } else {
        from = bodyStart; // Over the size limit: drop the introducer and ignore the rest.
      }
    }
  }

  private dispatch(body: string): void {
    const separator = body.indexOf(";");
    const code = separator < 0 ? body : body.slice(0, separator);
    const rest = separator < 0 ? "" : body.slice(separator + 1);
    switch (code) {
      case "0":
      case "2":
        this.setTitle(rest || null);
        break;
      case "133":
        this.promptMark(rest);
        break;
      case "9":
        this.osc9(rest);
        break;
      case "99":
        this.osc99(rest);
        break;
      case "777":
        this.osc777(rest);
        break;
      default:
        break;
    }
  }

  private setTitle(title: string | null): void {
    if (title === this.title) return;
    this.title = title;
    this.callbacks.onChange?.();
  }

  private promptMark(rest: string): void {
    const parts = rest.split(";");
    switch (parts[0]) {
      case "C":
        this.commandRunning = true;
        this.commandStartedAt = Date.now();
        this.callbacks.onChange?.();
        break;
      case "D": {
        const wasRunning = this.commandRunning;
        const startedAt = this.commandStartedAt;
        this.commandRunning = false;
        this.commandStartedAt = null;
        const code = parts[1] !== undefined && /^-?\d+$/.test(parts[1]) ? Number.parseInt(parts[1], 10) : 0;
        this.lastExitCode = code;
        if (wasRunning) {
          this.callbacks.onCommandFinished?.(code, startedAt === null ? 0 : Date.now() - startedAt);
          this.callbacks.onChange?.();
        }
        break;
      }
      case "A":
      case "B":
        if (this.commandRunning) {
          this.commandRunning = false;
          this.commandStartedAt = null;
          this.callbacks.onChange?.();
        }
        break;
      default:
        break;
    }
  }

  /** `9;4;...` is the ConEmu / Windows Terminal progress bar, and `9;1`..`9;12` are other ConEmu commands. */
  private osc9(body: string): void {
    if (!body.trim() || /^(?:[1-9]|1[0-2])(?:;|$)/.test(body)) return;
    this.callbacks.onNotification?.("", clip(body));
  }

  /** Kitty / Ghostty protocol: `99 ; key=value:key=value ; payload`. */
  private osc99(rest: string): void {
    const separator = rest.indexOf(";");
    const metadata = separator < 0 ? rest : rest.slice(0, separator);
    let payload = separator < 0 ? "" : rest.slice(separator + 1);
    const meta = new Map<string, string>();
    for (const field of metadata.split(":")) {
      const equals = field.indexOf("=");
      if (equals > 0) meta.set(field.slice(0, equals), field.slice(equals + 1));
    }
    const kind = meta.get("p") ?? "title";
    if (kind !== "title" && kind !== "body") return;
    if (meta.get("e") === "1") payload = Buffer.from(payload, "base64").toString("utf8");
    const id = meta.get("i") ?? "";
    let entry = this.pending.get(id);
    if (!entry) {
      if (this.pending.size >= MAX_PENDING_NOTIFICATIONS) {
        const oldest = this.pending.keys().next();
        if (!oldest.done) this.pending.delete(oldest.value);
      }
      entry = { title: "", body: "" };
      this.pending.set(id, entry);
    }
    if (kind === "title") entry.title = clip(entry.title + payload);
    else entry.body = clip(entry.body + payload);
    if (meta.get("d") === "0") return;
    this.pending.delete(id);
    if (entry.title || entry.body) this.callbacks.onNotification?.(entry.title, entry.body);
  }

  /** rxvt-unicode: `777 ; notify ; title ; body`. */
  private osc777(rest: string): void {
    const parts = rest.split(";");
    if (parts[0] !== "notify") return;
    const title = parts[1] ?? "";
    const body = parts.slice(2).join(";");
    if (!title && !body) return;
    this.callbacks.onNotification?.(clip(title), clip(body));
  }
}

const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g;
const STRING_RE = /\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g;
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC_INTERMEDIATE_RE = /\x1b[ -/]+[0-~]/g;
const ESC_SINGLE_RE = /\x1b[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** Removes terminal escape sequences and control characters, leaving the visible text. */
export function stripAnsi(raw: string): string {
  let text = raw
    .replace(OSC_RE, "")
    .replace(STRING_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC_INTERMEDIATE_RE, "")
    .replace(ESC_SINGLE_RE, "")
    .replace(/\r\n/g, "\n");
  if (text.includes("\r")) {
    text = text
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line;
        // A bare CR rewinds to column 0 and later text overwrites: keep the last non-empty segment.
        const segments = line.split("\r");
        for (let i = segments.length - 1; i >= 0; i--) if (segments[i]) return segments[i];
        return "";
      })
      .join("\n");
  }
  return text.replace(CONTROL_RE, "");
}

const NAMED_KEYS: Record<string, string> = {
  Enter: "\r",
  Tab: "\t",
  Escape: "\x1b",
  Esc: "\x1b",
  Space: " ",
  BSpace: "\x7f",
};

/** Keys that become `CSI 1 ; mod X` (or `SS3 X` unmodified) cursor sequences. */
const CURSOR_KEYS: Record<string, string> = {
  Up: "A",
  Down: "B",
  Right: "C",
  Left: "D",
  Home: "H",
  End: "F",
};

/** Keys that become `CSI n ; mod ~`. */
const TILDE_KEYS: Record<string, number> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};

const SS3_FUNCTION_KEYS: Record<string, string> = { F1: "P", F2: "Q", F3: "R", F4: "S" };

function encodeNamedKey(name: string, modifier: number): string | null {
  const cursor = CURSOR_KEYS[name];
  if (cursor) return modifier === 1 ? `\x1b[${cursor}` : `\x1b[1;${modifier}${cursor}`;
  const tilde = TILDE_KEYS[name];
  if (tilde !== undefined) return modifier === 1 ? `\x1b[${tilde}~` : `\x1b[${tilde};${modifier}~`;
  const ss3 = SS3_FUNCTION_KEYS[name];
  if (ss3) return modifier === 1 ? `\x1bO${ss3}` : `\x1b[1;${modifier}${ss3}`;
  return null;
}

function controlCharacter(char: string): string | null {
  if (/^[a-zA-Z]$/.test(char)) return String.fromCharCode(char.toLowerCase().charCodeAt(0) - 96);
  switch (char) {
    case "@":
      return "\x00";
    case "[":
      return "\x1b";
    case "\\":
      return "\x1c";
    case "]":
      return "\x1d";
    case "^":
      return "\x1e";
    case "_":
      return "\x1f";
    case "?":
      return "\x7f";
    default:
      return null;
  }
}

function encodeKey(spec: string): string | null {
  let ctrl = false;
  let alt = false;
  let shift = false;
  let base = spec;
  for (;;) {
    const match = /^([CMS])-(.+)$/s.exec(base);
    if (!match) break;
    if (match[1] === "C") ctrl = true;
    else if (match[1] === "M") alt = true;
    else shift = true;
    base = match[2];
  }
  const modified = ctrl || alt || shift;
  const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const csi = encodeNamedKey(base, modifier);
  if (csi) return csi;
  if (!modified) return NAMED_KEYS[base] ?? null;
  let sequence: string | null;
  if (base === "Tab") {
    if (shift && !ctrl) sequence = "\x1b[Z";
    else if (!ctrl && !shift) sequence = "\t";
    else return null;
    return alt ? `\x1b${sequence}` : sequence;
  }
  if (base === "Space") sequence = ctrl ? "\x00" : " ";
  else if (base === "BSpace") sequence = ctrl ? "\x08" : "\x7f";
  else if (base === "Enter" || base === "Escape" || base === "Esc") {
    if (ctrl || shift) return null;
    sequence = NAMED_KEYS[base];
  } else if ([...base].length === 1) {
    if (ctrl) sequence = controlCharacter(base);
    else sequence = shift ? base.toUpperCase() : base;
  } else {
    return null;
  }
  if (sequence === null) return null;
  return alt ? `\x1b${sequence}` : sequence;
}

/**
 * Turns an exact key token (`Enter`, `C-c`, `S-Tab`, `M-Left`, `F5`, ...) into the bytes a terminal
 * sends. Anything else, such as `npm test` or `Enter a value`, is passed through unchanged.
 */
export function expandTerminalKeys(keys: string, literal?: boolean): string {
  if (literal === true) return keys;
  return encodeKey(keys) ?? keys;
}
