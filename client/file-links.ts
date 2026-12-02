/** Finds file-like text in a terminal row. It guesses; the daemon decides whether the file exists. */

export interface FileCandidate {
  /** Column of the first character. */
  start: number;
  /** Column after the last character. */
  end: number;
  /** The path with its `:line:col` or `(line,col)` suffix, as printed. */
  text: string;
}

const EXTENSIONS = new Set(
  (
    "ts tsx js jsx mjs cjs json jsonc md mdx py pyi rs go java kt kts c h cc cpp cxx hpp cs fs rb php " +
    "sh bash zsh ps1 psm1 bat cmd toml yaml yml xml html htm css scss sass less txt log lock cfg ini " +
    "conf sql swift vue svelte gradle csv tsv env zig lua dart ex exs erl hs ml scala r jl nix tf proto " +
    "graphql gql svg png jpg jpeg gif pdf zip tar gz"
  ).split(" "),
);

// A path, then an optional `:line`, `:line:col`, `(line)` or `(line,col)`. It cannot start inside
// a word or a longer path, so `https://host/a/b` and `a/b` inside `x/a/b` are not found.
const PATH =
  /(?<![\w@+~./\\:-])((?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w@+~.-]+[\\/])*[\w@+~.-]*[\w@+~-][\w@+~.-]*)(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s?(\d+))?\))?/g;

const MAX_CANDIDATES_PER_ROW = 8;

function looksLikePath(path: string): boolean {
  if (!/[A-Za-z_]/.test(path)) return false;
  if (/[\\/]/.test(path)) return true;
  const extension = /\.([A-Za-z0-9]+)$/.exec(path);
  return extension !== null && EXTENSIONS.has(extension[1].toLowerCase());
}

/** `text` has one character per terminal column, so string indexes are column numbers. */
export function findFileCandidates(text: string): FileCandidate[] {
  const found: FileCandidate[] = [];
  PATH.lastIndex = 0;
  for (let hit = PATH.exec(text); hit; hit = PATH.exec(text)) {
    const suffixed = hit[2] !== undefined || hit[4] !== undefined;
    // A trailing dot or dash is sentence punctuation unless a line number follows.
    const path = suffixed ? hit[1] : hit[1].replace(/[.-]+$/, "");
    if (!looksLikePath(path)) continue;
    const length = suffixed ? hit[0].length : path.length;
    found.push({ start: hit.index, end: hit.index + length, text: text.slice(hit.index, hit.index + length) });
    if (found.length >= MAX_CANDIDATES_PER_ROW) break;
  }
  return found;
}

export interface ResolvedFile {
  /** Absolute path on the daemon host. */
  path: string;
  line?: number;
  column?: number;
  isDirectory: boolean;
}

interface Cached {
  at: number;
  result: Promise<ResolvedFile | null>;
}

/** Remembers answers for a few seconds, including "no such file", so hovering stays cheap. */
export function createResolveCache(
  resolve: (candidate: string) => Promise<ResolvedFile | null>,
  ttlMs: number,
  now: () => number,
): (candidate: string) => Promise<ResolvedFile | null> {
  const cache = new Map<string, Cached>();
  return (candidate) => {
    const time = now();
    const hit = cache.get(candidate);
    if (hit && time - hit.at < ttlMs) return hit.result;
    if (cache.size > 200) {
      for (const [key, value] of cache) if (time - value.at >= ttlMs) cache.delete(key);
    }
    // A failed lookup is treated as "not a file" and forgotten at once, so a later hover retries.
    const result = resolve(candidate).catch(() => {
      cache.delete(candidate);
      return null;
    });
    cache.set(candidate, { at: time, result });
    return result;
  };
}
