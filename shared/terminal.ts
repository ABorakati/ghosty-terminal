import { defineRpc, defineSubscription, PluginAttachmentSearchPayloadSchema } from "@getpaseo/plugin";
import { z } from "zod";
/**
 * Wire contract between the Ghostty panel (client) and the PTY host (server).
 *
 * Output travels as binary subscription events: `[opcode u8][payload]`.
 *  - Replay (0x01): buffered scrollback bytes for a re-attached session; sent first, possibly empty.
 *  - Output (0x02): live PTY bytes.
 *  - Exit   (0x03): payload is the exit code as int32 big-endian; the session is gone afterwards.
 */
export const TerminalOpcode = { Replay: 0x01, Output: 0x02, Exit: 0x03 } as const;

export type TerminalFrame =
  | { opcode: typeof TerminalOpcode.Replay | typeof TerminalOpcode.Output; payload: Uint8Array }
  | { opcode: typeof TerminalOpcode.Exit; exitCode: number };

export function encodeTerminalFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + payload.byteLength);
  bytes[0] = opcode;
  bytes.set(payload, 1);
  return bytes;
}

export function encodeExitFrame(exitCode: number): Uint8Array {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setInt32(0, exitCode);
  return encodeTerminalFrame(TerminalOpcode.Exit, payload);
}

/** The payload is a view into `bytes`, not a copy. */
export function decodeTerminalFrame(bytes: Uint8Array): TerminalFrame | null {
  if (bytes.byteLength < 1) return null;
  const payload = bytes.subarray(1);
  const opcode = bytes[0];
  if (opcode === TerminalOpcode.Replay || opcode === TerminalOpcode.Output)
    return { opcode, payload };
  if (opcode === TerminalOpcode.Exit && payload.byteLength >= 4)
    return {
      opcode,
      exitCode: new DataView(payload.buffer, payload.byteOffset, 4).getInt32(0),
    };
  return null;
}

/**
 * Attach to a session, creating it on first use. `sessionId` is chosen by the client and persisted
 * in the tab state, so a reloaded or re-mounted panel re-attaches to the same shell. Unmounting the
 * panel aborts the subscription but leaves the shell running (see server idle policy).
 */
export const terminalStream = defineSubscription({
  name: "ghostty.stream",
  input: z.object({
    sessionId: z.string().min(1),
    /** Optional owning workspace id for sidebar badges, notifications, and agent discovery. */
    workspaceId: z.string().optional(),
    /** Optional display label for the terminal. */
    name: z.string().optional(),
    /** Absolute working directory for a new session. Ignored on re-attach. */
    cwd: z.string().min(1),
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
  }),
  event: z.instanceof(Uint8Array),
});

/** Send keyboard/paste input. `data` is already encoded by the emulator (e.g. bracketed paste). */
export const terminalInput = defineRpc({
  name: "ghostty.input",
  input: z.object({ sessionId: z.string().min(1), data: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const terminalResize = defineRpc({
  name: "ghostty.resize",
  input: z.object({
    sessionId: z.string().min(1),
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
  }),
  output: z.object({ ok: z.boolean() }),
});

/** Kill the shell and forget the session. Idempotent. */
export const terminalKill = defineRpc({
  name: "ghostty.kill",
  input: z.object({ sessionId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

/**
 * Resolve text printed by a program (`src/a.ts:12:3`, `./x.rs`, `C:\\p\\f.py(10)`) to an existing file
 * or directory. Relative candidates resolve against the session's last known cwd (OSC 7 when the
 * shell reports it, else the session's start cwd), then `workspaceDir`. `null` when nothing exists.
 */
export const terminalResolveLink = defineRpc({
  name: "ghostty.resolve-link",
  input: z.object({
    sessionId: z.string().min(1),
    workspaceDir: z.string().min(1),
    candidate: z.string().min(1).max(2048),
  }),
  output: z
    .object({
      /** Absolute path on the daemon host. */
      path: z.string(),
      line: z.number().int().positive().optional(),
      column: z.number().int().positive().optional(),
      isDirectory: z.boolean(),
    })
    .nullable(),
});

/** Shells found on the daemon host, for the settings screen. `id` is stable (`pwsh`, `powershell`, `cmd`, `bash`, ...). */
export const terminalShells = defineRpc({
  name: "ghostty.shells",
  input: z.object({}),
  output: z.object({
    shells: z.array(
      z.object({ id: z.string(), label: z.string(), command: z.string(), args: z.array(z.string()) }),
    ),
    /** What `shell: ""` (auto) resolves to right now. */
    autoId: z.string(),
  }),
});

/** Installed font family names discovered on the daemon host, for the settings screen. */
export const terminalFonts = defineRpc({
  name: "ghostty.fonts",
  input: z.object({}),
  output: z.object({
    families: z.array(z.string()),
  }),
});

/** Live summary of a daemon-hosted Ghostty PTY session. */
export const SessionSummarySchema = z.object({
  id: z.string(),
  workspaceId: z.string().nullable(),
  cwd: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  /** Derived human-readable title combining running task/OSC title, agent, and directory. */
  displayTitle: z.string(),
  agentId: z.string().nullable(),
  agentTitle: z.string().nullable(),
  shellId: z.string(),
  cols: z.number().int(),
  rows: z.number().int(),
  running: z.boolean(),
  busy: z.boolean(),
  attachedCount: z.number().int(),
  createdAt: z.number(),
  lastActivityAt: z.number(),
});

export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** Snapshot of active Ghostty sessions, optionally filtered to one workspace. */
export const terminalSessions = defineRpc({
  name: "ghostty.sessions",
  input: z.object({
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    sessions: z.array(SessionSummarySchema),
  }),
});

/** Live stream of active Ghostty sessions for sidebar running badges and status surfaces. */
export const terminalSessionsStream = defineSubscription({
  name: "ghostty.sessions.stream",
  input: z.object({}),
  event: z.object({
    sessions: z.array(SessionSummarySchema),
  }),
});

/** Capture recent output lines from a Ghostty session. */
export const terminalCapture = defineRpc({
  name: "ghostty.capture",
  input: z.object({
    sessionId: z.string().min(1),
    lines: z.number().int().min(1).max(2000).optional(),
    stripAnsi: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    text: z.string(),
    totalLines: z.number().int(),
  }),
});

/** Attachment source search RPC: lets users attach live Ghostty terminal output to any composer. */
export const terminalAttachmentSearch = defineRpc({
  name: "ghostty.attachments.search",
  input: z.object({
    query: z.string().optional(),
    workspaceId: z.string().optional(),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});
