import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 4000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const CACHE_TTL_MS = 60_000;

const STYLE_SUFFIX =
  /\s+(?:Regular|Bold|Italic|Oblique|Light|ExtraLight|UltraLight|SemiLight|Thin|Hairline|Medium|SemiBold|DemiBold|ExtraBold|UltraBold|Black|Heavy|Book|Normal|Retina|Roman|Condensed|SemiCondensed|ExtraCondensed|Expanded|SemiExpanded|Narrow|Wide|Variable)$/i;

const MONO_OR_ICON_HINT =
  /mono|code|nerd|\bnf[mp]?\b|powerline|symbol|consola|courier|menlo|monaco|fira|hack|meslo|iosevka|jetbrains|cascadia|caskaydia|victor|maple|geist|mononoki|ubuntu|inconsolata|terminus|sarasa|fantasque|hackgen|hermit|blex|dejavu|liberation|hack|pragmata|recursive|berkeley|zed|commit|intel|0xproto|agave|anonym|arimo|aurulent|bigblue|bitstream|d2coding|daddy|droid|envy|gohu|heavydata|hurmit|imwriting|lekton|lilex|martian|mplus|noto|opendyslexic|overpass|profont|proggy|roboto|sharetech|shuretech|space|tinos/i;

function stripFontStyle(name: string): string {
  let result = name.replace(/\s*\([^)]*\)\s*$/g, "").trim();
  let previous = "";
  while (result !== previous) {
    previous = result;
    const next = result.replace(STYLE_SUFFIX, "").trim();
    if (next.length >= 2) result = next;
  }
  return result;
}

/** Parses Windows `reg query` output from HKLM/HKCU Fonts keys into candidate family names. */
export function parseWindowsRegistryFonts(output: string): string[] {
  const families = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+(.+?)\s+REG_\w+\s+(.+)$/.exec(line);
    if (!match) continue;
    const rawName = match[1].replace(/\s*\([^)]*\)\s*$/g, "").trim();
    if (!rawName) continue;
    for (const part of rawName.split(/\s+&\s+/)) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const base = stripFontStyle(cleaned);
      if (base) families.add(base);
      // Keep non-Bold/Italic named weight families too (e.g. "GeistMono NF Light") when they look
      // like coding/Nerd fonts, since Windows may register a weight-specific family on its own.
      if (cleaned !== base && !/\b(?:Bold|Italic|Oblique|Regular)\b/i.test(cleaned) && MONO_OR_ICON_HINT.test(cleaned)) {
        families.add(cleaned);
      }
    }
  }
  return [...families];
}

async function runText(command: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return "";
  }
}

async function detectWindows(): Promise<string[]> {
  const [hklm, hkcu] = await Promise.all([
    runText("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"]),
    runText("reg", ["query", "HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"]),
  ]);
  const families = new Set<string>([
    ...parseWindowsRegistryFonts(hklm),
    ...parseWindowsRegistryFonts(hkcu),
  ]);
  return [...families].sort((a, b) => a.localeCompare(b));
}

async function detectFcList(): Promise<string[]> {
  const stdout = await runText("fc-list", [":", "family"]);
  if (!stdout) return [];
  const families = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    for (const part of line.split(",")) {
      const name = part.trim();
      if (name) families.add(name);
    }
  }
  return [...families].sort((a, b) => a.localeCompare(b));
}

async function detectMacOs(): Promise<string[]> {
  const fc = await detectFcList();
  if (fc.length > 0) return fc;
  const dirs = ["/System/Library/Fonts", "/Library/Fonts", path.join(homedir(), "Library", "Fonts")];
  const families = new Set<string>();
  for (const dir of dirs) {
    try {
      const entries = await readdir(dir);
      for (const entry of entries) {
        if (!/\.(?:ttf|otf|ttc)$/i.test(entry)) continue;
        const stem = entry
          .replace(/\.(?:ttf|otf|ttc)$/i, "")
          .replace(/[-_](?:Regular|Bold|Italic|BoldItalic|Light|Medium|SemiBold|Thin|Black|Oblique|VF|Variable)$/i, "")
          .replace(/([a-z])([A-Z])/g, "$1 $2")
          .replace(/[-_]+/g, " ")
          .trim();
        if (stem) families.add(stem);
      }
    } catch {
      // Directory may not exist or be readable.
    }
  }
  return [...families].sort((a, b) => a.localeCompare(b));
}

let cached: { at: number; promise: Promise<string[]> } | null = null;

/** Discovers installed font families on the daemon host (cached briefly). */
export function detectFontFamilies(): Promise<string[]> {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.promise;
  const promise = (async () => {
    if (process.platform === "win32") return detectWindows();
    if (process.platform === "darwin") return detectMacOs();
    return detectFcList();
  })().catch(() => []);
  cached = { at: now, promise };
  return promise;
}
