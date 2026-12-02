import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { TerminalSettings } from "../shared/settings";

export interface ShellInfo {
  id: string;
  label: string;
  command: string;
  args: string[];
}

export interface ResolvedShell {
  file: string;
  args: string[];
  /** Id of the shell that runs: a detected id, or `custom`. */
  id: string;
  /** Human-readable line for the terminal when the configured shell could not be used. */
  notice?: string;
}

const WINDOWS = process.platform === "win32";
const WINDOWS_EXTENSIONS = ["", ".exe", ".cmd", ".bat", ".com"];

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function pathDirectories(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
}

/** Returns the first existing file, normalized: cmd.exe misreads a forward-slash path to itself as switches. */
async function firstFile(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) if (await isFile(candidate)) return path.normalize(candidate);
  return null;
}

/** Looks `command` up as an absolute path or on PATH (with executable extensions on Windows). */
export async function resolveCommand(command: string): Promise<string | null> {
  const expanded = command === "~" || /^~[\\/]/.test(command) ? path.join(homedir(), command.slice(1)) : command;
  const extensions = WINDOWS && !/\.(exe|cmd|bat|com)$/i.test(expanded) ? WINDOWS_EXTENSIONS : [""];
  if (path.isAbsolute(expanded)) return firstFile(extensions.map((extension) => expanded + extension));
  if (/[\\/]/.test(expanded)) return null;
  return firstFile(pathDirectories().flatMap((directory) => extensions.map((extension) => path.join(directory, expanded + extension))));
}

async function detectWindows(): Promise<ShellInfo[]> {
  const system32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const programFiles = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432].filter(
    (value): value is string => Boolean(value),
  );
  const onPathOr = async (name: string, fallbacks: string[]) => (await resolveCommand(name)) ?? firstFile(fallbacks);
  // PATH may hold WSL's bash.exe stub, so look only where Git for Windows installs its own.
  const gitBash = async () => {
    const git = await resolveCommand("git.exe");
    return firstFile(
      [
        ...programFiles.map((root) => path.join(root, "Git")),
        path.join(process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"), "Programs", "Git"),
        ...(git ? [path.resolve(path.dirname(git), "..")] : []),
      ].map((root) => path.join(root, "bin", "bash.exe")),
    );
  };
  const localAppData = process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local");
  const [pwsh, powershell, cmd, bash, wsl, nu] = await Promise.all([
    onPathOr("pwsh.exe", programFiles.map((root) => path.join(root, "PowerShell", "7", "pwsh.exe"))),
    onPathOr("powershell.exe", [path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")]),
    onPathOr("cmd.exe", [path.join(system32, "cmd.exe")]),
    gitBash(),
    onPathOr("wsl.exe", [path.join(system32, "wsl.exe")]),
    onPathOr("nu.exe", [
      path.join(localAppData, "Programs", "nu", "bin", "nu.exe"),
      ...programFiles.map((root) => path.join(root, "nu", "bin", "nu.exe")),
      path.join(homedir(), ".cargo", "bin", "nu.exe"),
    ]),
  ]);
  const found: [string, string, string | null, string[]][] = [
    ["pwsh", "PowerShell 7", pwsh, ["-NoLogo"]],
    ["powershell", "Windows PowerShell", powershell, ["-NoLogo"]],
    ["cmd", "Command Prompt", cmd, []],
    ["git-bash", "Git Bash", bash, ["--login", "-i"]],
    ["wsl", "WSL", wsl, []],
    ["nu", "Nushell", nu, []],
  ];
  return found.flatMap(([id, label, command, args]) => (command ? [{ id, label, command, args }] : []));
}

async function detectPosix(): Promise<ShellInfo[]> {
  const listed: string[] = [];
  try {
    for (const line of (await readFile("/etc/shells", "utf8")).split("\n")) {
      const entry = line.trim();
      if (entry && !entry.startsWith("#")) listed.push(entry);
    }
  } catch {
    // No /etc/shells: rely on the directories below.
  }
  const directories = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
  const shells: ShellInfo[] = [];
  const own = process.env.SHELL;
  const names = ["bash", "zsh", "fish", "sh"];
  if (own) {
    const name = path.basename(own);
    if (!names.includes(name)) names.unshift(name);
    if (await isFile(own)) shells.push({ id: name, label: name, command: own, args: [] });
  }
  for (const name of names) {
    if (shells.some((shell) => shell.id === name)) continue;
    const command = await firstFile([
      ...listed.filter((entry) => path.basename(entry) === name),
      ...directories.map((directory) => path.join(directory, name)),
    ]);
    if (command) shells.push({ id: name, label: name, command, args: [] });
  }
  return shells;
}

const DETECTION_TTL_MS = 30_000;
let detection: { expires: number; shells: Promise<ShellInfo[]> } | undefined;

/** Cached briefly: starting a session must not rescan PATH each time. */
export function detectShells(): Promise<ShellInfo[]> {
  const now = Date.now();
  if (!detection || detection.expires <= now) {
    detection = { expires: now + DETECTION_TTL_MS, shells: WINDOWS ? detectWindows() : detectPosix() };
  }
  return detection.shells;
}

function pickAuto(shells: ShellInfo[]): ShellInfo {
  const auto = WINDOWS ? shells.find((shell) => ["pwsh", "powershell", "cmd"].includes(shell.id)) : shells[0];
  return (
    auto ?? {
      id: WINDOWS ? "cmd" : "bash",
      label: WINDOWS ? "Command Prompt" : "bash",
      command: WINDOWS ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe") : "/bin/bash",
      args: [],
    }
  );
}

export async function autoShellId(): Promise<string> {
  return pickAuto(await detectShells()).id;
}

/** Splits on whitespace; `"double quotes"` group words and `\"` inside quotes is a literal quote. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted && char === "\\" && text[index + 1] === '"') {
      current += '"';
      index++;
    } else if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

function dim(message: string): string {
  return `\x1b[2m[ghostty] ${message}\x1b[0m\r\n`;
}

/** Applies the user's settings to the detected shells; an unusable choice falls back to auto with a notice. */
export async function resolveShell(settings: TerminalSettings): Promise<ResolvedShell> {
  const shells = await detectShells();
  const auto = pickAuto(shells);
  const extra = splitArgs(settings.shellArgs);
  const fromInfo = (info: ShellInfo, notice?: string): ResolvedShell => ({
    file: info.command,
    args: extra.length > 0 ? extra : info.args,
    id: info.id,
    ...(notice ? { notice } : {}),
  });
  const choice = settings.shell.trim();
  if (!choice) return fromInfo(auto);
  if (choice === "custom") {
    const command = settings.customCommand.trim().replace(/^"(.*)"$/, "$1");
    const found = command ? await resolveCommand(command) : null;
    if (found) return { file: found, args: extra, id: "custom" };
    return fromInfo(auto, dim(`shell "${command || "custom"}" not found, using ${auto.id}`));
  }
  const detected = shells.find((shell) => shell.id === choice);
  if (detected) return fromInfo(detected);
  return fromInfo(auto, dim(`shell "${choice}" not found, using ${auto.id}`));
}
