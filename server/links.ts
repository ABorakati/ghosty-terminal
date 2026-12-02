import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface LinkContext {
  /** Where the shell last reported it was (OSC 7), if it ever did. */
  cwd?: string;
  startCwd?: string;
  workspaceDir: string;
}

export interface ResolvedLink {
  path: string;
  line?: number;
  column?: number;
  isDirectory: boolean;
}

export interface ParsedLink {
  target: string;
  line?: number;
  column?: number;
}

const WINDOWS = process.platform === "win32";
const CACHE_TTL_MS = 2000;
const CACHE_LIMIT = 512;

const LINE_SUFFIXES = [
  /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i,
  /\((\d+)(?:\s*,\s*(\d+))?\)$/,
  /:(\d+)(?::(\d+))?$/,
];

function count(text: string, char: string): number {
  let total = 0;
  for (const current of text) if (current === char) total++;
  return total;
}

/** Strips wrappers and trailing punctuation, then splits off a `:line:col`, `(line,col)` or `#Lline` suffix. */
export function parseLinkText(raw: string): ParsedLink | null {
  let text = raw.trim();
  while (text.length > 0 && "\"'`<[{(".includes(text[0])) text = text.slice(1);
  for (;;) {
    const last = text[text.length - 1];
    const before = text[text.length - 2];
    const strip =
      last !== undefined &&
      ("\"'`,;!?:".includes(last) ||
        (last === "." && text.length > 1 && before !== "." && before !== "/" && before !== "\\") ||
        (last === ")" && !/\(\d+(?:\s*,\s*\d+)?\)$/.test(text) && count(text, "(") < count(text, ")")) ||
        (last === "]" && count(text, "[") < count(text, "]")) ||
        (last === "}" && count(text, "{") < count(text, "}")) ||
        (last === ">" && count(text, "<") < count(text, ">")));
    if (!strip) break;
    text = text.slice(0, -1);
  }
  let target = text;
  let line: number | undefined;
  let column: number | undefined;
  for (const suffix of LINE_SUFFIXES) {
    const match = suffix.exec(text);
    if (!match) continue;
    const head = text.slice(0, match.index);
    // `C:12` is a drive letter followed by digits, not a file with a line.
    if (head.length === 0 || (head.length === 1 && /[A-Za-z]/.test(head))) continue;
    target = head;
    const parsedLine = Number(match[1]);
    const parsedColumn = match[2] === undefined ? 0 : Number(match[2]);
    if (parsedLine > 0) line = parsedLine;
    if (parsedColumn > 0) column = parsedColumn;
    break;
  }
  if (target.length === 0 || target.includes("\0")) return null;
  return {
    target,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

function fileUrlToPath(url: string): string | null {
  try {
    const parsed = new URL(url);
    let result = decodeURIComponent(parsed.pathname);
    if (WINDOWS) {
      if (/^\/[A-Za-z]:/.test(result)) result = result.slice(1);
      else if (parsed.hostname && parsed.hostname !== "localhost") result = `\\\\${parsed.hostname}${result.replace(/\//g, "\\")}`;
    }
    return path.normalize(result);
  } catch {
    return null;
  }
}

/** Candidate absolute paths for `target`, most likely first. */
export function candidatePaths(target: string, context: LinkContext): string[] {
  if (/^file:\/\//i.test(target)) {
    const converted = fileUrlToPath(target);
    return converted ? [converted] : [];
  }
  if (target === "~" || /^~[\\/]/.test(target)) return [path.join(homedir(), target.slice(1))];
  if (WINDOWS && /^\/[A-Za-z]\//.test(target)) {
    // Git Bash style `/c/Users/x`.
    return [`${target[1].toUpperCase()}:${target.slice(2)}`, path.resolve(target)];
  }
  if (path.isAbsolute(target)) return [path.resolve(target)];
  const bases = [context.cwd, context.startCwd, context.workspaceDir].filter(
    (base, index, all): base is string => Boolean(base) && all.indexOf(base) === index,
  );
  const candidates = bases.map((base) => path.resolve(base, target));
  // `a/src/x.ts` and `b/src/x.ts` as printed by `git diff`.
  if (/^[ab][\\/]/.test(target)) candidates.push(...bases.map((base) => path.resolve(base, target.slice(2))));
  return candidates;
}

interface CacheEntry {
  expires: number;
  isDirectory: boolean | null;
}

const cache = new Map<string, CacheEntry>();

async function statCached(candidate: string): Promise<boolean | null> {
  const now = Date.now();
  const hit = cache.get(candidate);
  if (hit) {
    cache.delete(candidate);
    if (hit.expires > now) {
      cache.set(candidate, hit);
      return hit.isDirectory;
    }
  }
  let isDirectory: boolean | null;
  try {
    isDirectory = (await stat(candidate)).isDirectory();
  } catch {
    isDirectory = null;
  }
  cache.set(candidate, { expires: now + CACHE_TTL_MS, isDirectory });
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return isDirectory;
}

export async function resolveLink(candidate: string, context: LinkContext): Promise<ResolvedLink | null> {
  const parsed = parseLinkText(candidate);
  if (!parsed) return null;
  for (const absolute of candidatePaths(parsed.target, context)) {
    const isDirectory = await statCached(absolute);
    if (isDirectory === null) continue;
    return {
      path: absolute,
      isDirectory,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
      ...(parsed.column !== undefined ? { column: parsed.column } : {}),
    };
  }
  return null;
}
