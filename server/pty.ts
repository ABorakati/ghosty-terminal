/// <reference types="node" />
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";

/**
 * The part of node-pty this plugin uses. `encoding: null` makes `onData` yield Buffers on POSIX;
 * the Windows backend always delivers utf8-decoded strings (it never splits a character).
 */
export interface Pty {
  readonly pid: number;
  onData(listener: (data: string | Uint8Array) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(): void;
}

interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string>;
      encoding: null;
    },
  ): Pty;
}

const PLUGIN_ID = "paseo-ghostty-terminal";

/**
 * The daemon bundles `index.server.ts` with esbuild and evaluates the bundle with its own
 * `require`, so a bundled node-pty could not find its `.node` binaries or worker script. Load it
 * from the plugin directory at runtime instead, through a `createRequire` the bundler cannot see.
 */
function pluginDirectories(): string[] {
  const home = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const found: string[] = [];
  const override = process.env.PASEO_GHOSTTY_TERMINAL_DIR;
  if (override) found.push(override);
  try {
    const config = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const configured = config.plugins?.[PLUGIN_ID]?.path;
    if (typeof configured === "string") found.push(configured);
  } catch {
    // No readable config: fall through to the managed install directory.
  }
  const managed = path.join(home, "plugins", PLUGIN_ID);
  if (existsSync(managed)) {
    for (const version of readdirSync(managed)) {
      const base = path.join(managed, version);
      found.push(
        path.join(base, "checkout"),
        path.join(base, "node_modules", PLUGIN_ID),
        path.join(base, "node_modules", "ghosty-terminal"),
        base,
      );
    }
  }
  return found;
}

let loaded: PtyModule | null = null;

export function loadPty(): PtyModule {
  if (loaded) return loaded;
  const candidates = pluginDirectories();
  for (const directory of candidates) {
    if (!existsSync(path.join(directory, "node_modules", "node-pty", "package.json"))) continue;
    const load = createRequire(path.join(directory, "package.json"));
    loaded = load("node-pty") as PtyModule;
    return loaded;
  }
  throw new Error(
    `node-pty is not installed for ${PLUGIN_ID}. Run "npm install" in the plugin directory. Searched: ${candidates.join(", ") || "(none)"}`,
  );
}

export function shellEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  // The daemon runs inside Electron; this flag would turn Electron apps launched from the shell into Node.
  delete env.ELECTRON_RUN_AS_NODE;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "ghosty-terminal";
  return env;
}
