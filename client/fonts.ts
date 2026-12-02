import type { TerminalSettings } from "../shared/settings";

// This plugin typechecks without the DOM library. Declare only what font probing uses.
interface FontCanvasContext {
  font: string;
  measureText(text: string): { width: number };
}

interface FontCanvas {
  getContext(type: "2d"): FontCanvasContext | null;
}

interface FontDomGlobals {
  document?: { createElement?(tag: string): unknown };
}

export interface DetectedFont {
  family: string;
  nerdFont: boolean;
  monospace: boolean;
}

export interface ClientFontCatalog {
  /** Monospace and Nerd Font families actually loadable by this client's canvas. */
  fonts: DetectedFont[];
  /** Detected Nerd Font / icon symbol families suitable as icon fallbacks. */
  nerdFonts: string[];
}

export interface TerminalFontConfig {
  /** Resolved CSS font-family stack passed to Canvas2D. */
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fontLigatures: boolean;
}

export const ICON_FONT_AUTO = "";
export const ICON_FONT_NONE = "none";

export const FONT_SIZE_OPTIONS = [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24] as const;
export const LINE_HEIGHT_OPTIONS = [1.0, 1.1, 1.2, 1.3, 1.4, 1.5] as const;

/** Default coding fonts when `fontFamily` is "" (Auto). Prefers ligature-capable fonts first. */
const DEFAULT_CODE_FONTS = [
  "JetBrains Mono",
  "Cascadia Code",
  "Fira Code",
  "SF Mono",
  "Menlo",
  "Monaco",
  "Cascadia Mono",
  "Consolas",
  "DejaVu Sans Mono",
  "Liberation Mono",
] as const;

/** Dedicated symbol-only Nerd Fonts checked before full Nerd Fonts for icon fallback. */
const SYMBOLS_NERD_FONTS = ["Symbols Nerd Font Mono", "Symbols Nerd Font"] as const;

/** Curated coding and Nerd Fonts probed on the client even if the daemon is remote. */
const CURATED_FONTS = [
  "Symbols Nerd Font Mono",
  "Symbols Nerd Font",
  "JetBrainsMono Nerd Font Mono",
  "JetBrainsMono Nerd Font",
  "JetBrainsMono NFM",
  "JetBrainsMono NF",
  "CaskaydiaCove Nerd Font Mono",
  "CaskaydiaCove Nerd Font",
  "CaskaydiaCove NFM",
  "CaskaydiaCove NF",
  "CaskaydiaMono Nerd Font Mono",
  "FiraCode Nerd Font Mono",
  "FiraCode Nerd Font",
  "FiraCode NFM",
  "GeistMono Nerd Font Mono",
  "GeistMono Nerd Font",
  "GeistMono NFM",
  "GeistMono NF",
  "Hack Nerd Font Mono",
  "Hack Nerd Font",
  "MesloLGS NF",
  "MesloLGS Nerd Font Mono",
  "MesloLGM Nerd Font Mono",
  "Iosevka Nerd Font Mono",
  "Iosevka Nerd Font",
  "Mononoki Nerd Font Mono",
  "Mononoki Nerd Font",
  "UbuntuMono Nerd Font Mono",
  "UbuntuMono Nerd Font",
  "VictorMono Nerd Font Mono",
  "Maple Mono NF",
  "Maple Mono",
  "JetBrains Mono",
  "Cascadia Code",
  "Cascadia Mono",
  "Fira Code",
  "Geist Mono",
  "Monaspace Neon",
  "Monaspace Argon",
  "Monaspace Xenon",
  "Monaspace Radon",
  "Monaspace Krypton",
  "Iosevka",
  "Victor Mono",
  "Berkeley Mono",
  "Commit Mono",
  "Intel One Mono",
  "Recursive Mono Linear Static",
  "Zed Mono",
  "SF Mono",
  "Menlo",
  "Monaco",
  "Consolas",
  "Ubuntu Mono",
  "Source Code Pro",
  "IBM Plex Mono",
  "Hack",
  "Inconsolata",
  "DejaVu Sans Mono",
  "Liberation Mono",
  "Roboto Mono",
  "Courier New",
] as const;

const EMOJI_SYMBOL_FALLBACKS = [
  "Apple Symbols",
  "Segoe UI Symbol",
  "Noto Sans Symbols 2",
  "Apple Color Emoji",
  "Segoe UI Emoji",
  "Noto Color Emoji",
] as const;

const GENERIC_FAMILIES: Record<string, true> = {
  monospace: true,
  "ui-monospace": true,
  "sans-serif": true,
  serif: true,
  "system-ui": true,
  cursive: true,
  fantasy: true,
  emoji: true,
  math: true,
  fangsong: true,
};
const NERD_FONT_PATTERN = /nerd\s*font|\bnf[mp]?\b|powerline|symbols\s*nerd/i;
const NERD_MONO_PATTERN = /nerd\s*font\s*mono|\bnfm\b/i;

export function isNerdFontName(family: string): boolean {
  return NERD_FONT_PATTERN.test(family);
}

/** Strips unsafe CSS characters and wraps non-generic family names in double quotes. */
export function formatFontFamily(raw: string): string {
  const cleaned = raw.replace(/["'\\;\r\n]/g, "").trim();
  if (!cleaned) return "";
  if (GENERIC_FAMILIES[cleaned.toLowerCase()]) return cleaned.toLowerCase();
  return `"${cleaned}"`;
}

/** Parses a single family name or a comma-separated CSS font-family list into clean names. */
export function parseFontList(input: string): string[] {
  const result: string[] = [];
  for (const part of input.split(",")) {
    const cleaned = part.replace(/["'\\;\r\n]/g, "").trim();
    if (cleaned) result.push(cleaned);
  }
  return result;
}

function appendUnique(target: string[], seen: Set<string>, families: readonly string[]): void {
  for (const family of families) {
    const formatted = formatFontFamily(family);
    if (!formatted) continue;
    const key = formatted.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(formatted);
  }
}

/** Sorts Nerd Fonts with Symbols Nerd Font and Mono/NFM variants first for crisp grid fit. */
export function sortNerdFonts(families: readonly string[]): string[] {
  const rank = (name: string) => {
    if (/^symbols\s+nerd\s+font\s+mono$/i.test(name)) return 0;
    if (/^symbols\s+nerd\s+font$/i.test(name)) return 1;
    if (NERD_MONO_PATTERN.test(name)) return 2;
    if (!/\bpropo\b|\bnfp\b/i.test(name)) return 3;
    return 4;
  };
  return [...families].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Builds the final CSS font-family stack: primary font -> icon fallback -> emoji/symbols -> monospace. */
export function buildTerminalFontStack(
  settings: Pick<TerminalSettings, "fontFamily" | "iconFont">,
  detectedNerdFonts: readonly string[] = [],
): string {
  const stack: string[] = [];
  const seen = new Set<string>();

  const primary = parseFontList(settings.fontFamily);
  if (primary.length > 0) {
    appendUnique(stack, seen, primary);
  } else {
    appendUnique(stack, seen, DEFAULT_CODE_FONTS);
  }

  const iconChoice = settings.iconFont.trim();
  if (iconChoice.toLowerCase() !== ICON_FONT_NONE) {
    if (iconChoice !== ICON_FONT_AUTO) {
      appendUnique(stack, seen, parseFontList(iconChoice));
    }
    appendUnique(stack, seen, SYMBOLS_NERD_FONTS);
    appendUnique(stack, seen, sortNerdFonts(detectedNerdFonts));
  }

  appendUnique(stack, seen, EMOJI_SYMBOL_FALLBACKS);
  appendUnique(stack, seen, ["monospace"]);
  return stack.join(", ");
}

export function terminalFontConfig(
  settings: Pick<TerminalSettings, "fontFamily" | "iconFont" | "fontSize" | "lineHeight" | "fontLigatures">,
  detectedNerdFonts: readonly string[] = [],
): TerminalFontConfig {
  return {
    fontFamily: buildTerminalFontStack(settings, detectedNerdFonts),
    fontSize: Math.max(8, Math.min(32, Math.round(settings.fontSize))),
    lineHeight: Math.max(1, Math.min(2, Math.round(settings.lineHeight * 100) / 100)),
    fontLigatures: settings.fontLigatures,
  };
}

export function terminalFontKey(config: TerminalFontConfig): string {
  return `${config.fontFamily}|${config.fontSize}|${config.lineHeight}|${config.fontLigatures ? 1 : 0}`;
}

const PROBE_SAMPLE = "mmmmmmmmmmlli0123456789!@#->=";
const MONO_NARROW = "iiiiiiiiii";
const MONO_WIDE = "WWWWWWWWWW";
const BASE_FALLBACKS = ["monospace", "serif", "sans-serif"] as const;

let cachedProbeKey: string | null = null;
let cachedProbeResult: ClientFontCatalog | null = null;

/**
 * Probes candidate font families synchronously on an offscreen Canvas2D context.
 * Returns only fonts actually loadable on this client, filtering to monospace and Nerd Fonts.
 */
export function probeClientFonts(hostFamilies: readonly string[] = []): ClientFontCatalog {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const family of [...CURATED_FONTS, ...hostFamilies]) {
    const cleaned = family.replace(/["'\\;\r\n]/g, "").trim();
    if (!cleaned || GENERIC_FAMILIES[cleaned.toLowerCase()]) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(cleaned);
  }

  const cacheKey = candidates.join("\0");
  if (cachedProbeKey === cacheKey && cachedProbeResult) return cachedProbeResult;

  const dom = globalThis as unknown as FontDomGlobals;
  const canvas = dom.document?.createElement?.("canvas") as FontCanvas | undefined;
  const ctx = canvas?.getContext?.("2d") ?? null;
  if (!ctx) {
    const fallbackFonts: DetectedFont[] = candidates
      .filter((family) => isNerdFontName(family) || /mono|code|consolas|courier|menlo|monaco/i.test(family))
      .map((family) => ({ family, nerdFont: isNerdFontName(family), monospace: !/\bpropo\b/i.test(family) }));
    return {
      fonts: fallbackFonts,
      nerdFonts: sortNerdFonts(fallbackFonts.filter((font) => font.nerdFont).map((font) => font.family)),
    };
  }

  const baselines = BASE_FALLBACKS.map((fallback) => {
    ctx.font = `72px ${fallback}`;
    return ctx.measureText(PROBE_SAMPLE).width;
  });

  const fonts: DetectedFont[] = [];
  for (const family of candidates) {
    const quoted = formatFontFamily(family);
    let available = false;
    for (let i = 0; i < BASE_FALLBACKS.length; i++) {
      ctx.font = `72px ${quoted}, ${BASE_FALLBACKS[i]}`;
      if (ctx.measureText(PROBE_SAMPLE).width !== baselines[i]) {
        available = true;
        break;
      }
    }
    if (!available) continue;

    ctx.font = `72px ${quoted}, sans-serif`;
    const narrow = ctx.measureText(MONO_NARROW).width;
    const wide = ctx.measureText(MONO_WIDE).width;
    const monospace = Math.abs(narrow - wide) < 1.5;
    const nerdFont = isNerdFontName(family);

    // Keep all monospace fonts and all Nerd Fonts (including Symbols Nerd Font / Propo).
    if (!monospace && !nerdFont) continue;
    fonts.push({ family, nerdFont, monospace });
  }

  fonts.sort((a, b) => {
    if (a.monospace !== b.monospace) return a.monospace ? -1 : 1;
    if (a.nerdFont !== b.nerdFont) return a.nerdFont ? -1 : 1;
    return a.family.localeCompare(b.family);
  });

  const nerdFonts = sortNerdFonts(fonts.filter((font) => font.nerdFont).map((font) => font.family));
  const catalog: ClientFontCatalog = { fonts, nerdFonts };
  cachedProbeKey = cacheKey;
  cachedProbeResult = catalog;
  return catalog;
}
