/**
 * Text search over a terminal buffer: scrollback plus the screen. The buffer is read through
 * `FindSource`, so the search needs neither the DOM nor ghostty-web.
 *
 * Rows that soft-wrap (the source says a row continues the one above) are joined into one logical
 * line, so a match can cross a row break. That information exists only for screen rows; scrollback
 * rows are searched one by one.
 */

export interface FindRow {
  /** One entry per drawn character; wide characters and grapheme clusters count once. */
  text: string;
  /** For each character of `text`, the first column it covers. Present only when asked for. */
  starts?: number[];
  /** For each character of `text`, the column after the last one it covers. Present only when asked for. */
  ends?: number[];
}

export interface FindSource {
  /** Rows above the screen. Absolute row 0 is the oldest scrollback row. */
  scrollbackLength(): number;
  /** Rows on screen. Absolute rows `scrollbackLength()` and up are the screen. */
  screenRows(): number;
  readRow(row: number, withColumns: boolean): FindRow | null;
  /** True when a screen row continues the row above it. */
  continuesAbove(row: number): boolean;
}

export interface FindOptions {
  caseSensitive: boolean;
  regex: boolean;
}

export type FindStatus =
  | { state: "idle" }
  | { state: "invalid"; message: string }
  | {
      state: "searching" | "done";
      total: number;
      /** 1-based, 0 when nothing matches. */
      current: number;
      /** The search stopped at `MAX_MATCHES`. */
      capped: boolean;
    };

/** Cells covered by a match on one absolute row; `endColumn` is exclusive. */
export interface FindSegment {
  row: number;
  column: number;
  endColumn: number;
  current: boolean;
}

interface Match {
  /** Absolute first row of the logical line. */
  row: number;
  rowCount: number;
  /** Offset in the joined text of the logical line. */
  start: number;
  length: number;
}

export const MAX_MATCHES = 5000;
const SLICE_ROWS = 500;

export interface Finder {
  search(query: string, options: FindOptions): void;
  /** Searches again with the last query, keeping the current match when it still exists. */
  refresh(): void;
  next(): void;
  previous(): void;
  clear(): void;
  active(): boolean;
  /** Segments of the matches that touch absolute rows `first` to `last`. */
  segments(first: number, last: number): FindSegment[];
  /** Absolute rows of the current match, or null. */
  currentRows(): { first: number; last: number } | null;
}

export interface FinderHooks {
  schedule(task: () => void): void;
  onStatus(status: FindStatus): void;
  /** The current match changed because of next, previous or a new query. */
  onReveal(): void;
  /** Matches changed, so highlights need redrawing. */
  onMatches(): void;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPattern(query: string, options: FindOptions): RegExp | string {
  try {
    return new RegExp(options.regex ? query : escapeRegExp(query), options.caseSensitive ? "g" : "gi");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function createFinder(source: FindSource, hooks: FinderHooks): Finder {
  let query = "";
  let options: FindOptions = { caseSensitive: false, regex: false };
  let matches: Match[] = [];
  let current = -1;
  let capped = false;
  let generation = 0;
  let scanning = false;
  let located = new WeakMap<Match, Array<{ row: number; column: number; endColumn: number }>>();

  const status = (): FindStatus => {
    if (query === "") return { state: "idle" };
    return {
      state: scanning ? "searching" : "done",
      total: matches.length,
      current: current >= 0 ? current + 1 : 0,
      capped,
    };
  };
  const publish = () => hooks.onStatus(status());

  function scan(pattern: RegExp, keep: Match | null) {
    const mine = ++generation;
    const previous = current;
    const found: Match[] = [];
    const total = source.scrollbackLength() + source.screenRows();
    const screenStart = source.scrollbackLength();
    let row = 0;
    let lineRow = 0;
    let lineRows = 0;
    let lineText = "";
    capped = false;
    scanning = true;
    located = new WeakMap();

    const flush = () => {
      if (lineRows === 0) return;
      const text = lineText.trimEnd();
      pattern.lastIndex = 0;
      for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
        if (hit[0].length === 0) {
          pattern.lastIndex += 1;
          continue;
        }
        found.push({ row: lineRow, rowCount: lineRows, start: hit.index, length: hit[0].length });
        if (found.length >= MAX_MATCHES) {
          capped = true;
          break;
        }
      }
      lineRows = 0;
      lineText = "";
    };

    const step = () => {
      if (mine !== generation) return;
      const end = Math.min(total, row + SLICE_ROWS);
      for (; row < end && !capped; row++) {
        const read = source.readRow(row, false);
        if (!read) continue;
        if (lineRows > 0 && row >= screenStart && source.continuesAbove(row)) {
          lineText += read.text;
          lineRows += 1;
          continue;
        }
        flush();
        if (capped) break;
        lineRow = row;
        lineRows = 1;
        lineText = read.text;
      }
      if (row >= total || capped) {
        flush();
        matches = found;
        scanning = false;
        const kept = keep ? matches.findIndex((m) => m.row === keep.row && m.start === keep.start) : -1;
        // A new search lands on the newest match: that is the output the user just saw.
        if (keep === null) current = matches.length - 1;
        else current = kept >= 0 ? kept : Math.min(previous, matches.length - 1);
        publish();
        hooks.onMatches();
        if (keep === null && current >= 0) hooks.onReveal();
        return;
      }
      matches = found;
      current = keep === null ? found.length - 1 : Math.min(previous, found.length - 1);
      publish();
      hooks.schedule(step);
    };
    step();
  }

  function begin(keep: Match | null) {
    if (query === "") {
      generation++;
      scanning = false;
      matches = [];
      current = -1;
      hooks.onStatus({ state: "idle" });
      hooks.onMatches();
      return;
    }
    const pattern = buildPattern(query, options);
    if (typeof pattern === "string") {
      generation++;
      scanning = false;
      matches = [];
      current = -1;
      hooks.onStatus({ state: "invalid", message: pattern });
      hooks.onMatches();
      return;
    }
    scan(pattern, keep);
  }

  function locate(match: Match) {
    const cached = located.get(match);
    if (cached) return cached;
    const segments: Array<{ row: number; column: number; endColumn: number }> = [];
    const matchEnd = match.start + match.length;
    let offset = 0;
    for (let k = 0; k < match.rowCount && offset < matchEnd; k++) {
      const read = source.readRow(match.row + k, true);
      if (!read || !read.starts || !read.ends) break;
      const length = read.text.length;
      const from = Math.max(match.start, offset);
      const to = Math.min(matchEnd, offset + length);
      if (from < to) {
        segments.push({
          row: match.row + k,
          column: read.starts[from - offset],
          endColumn: read.ends[to - 1 - offset],
        });
      }
      offset += length;
    }
    located.set(match, segments);
    return segments;
  }

  function move(delta: number) {
    if (matches.length === 0) return;
    current = (current + delta + matches.length) % matches.length;
    publish();
    hooks.onMatches();
    hooks.onReveal();
  }

  return {
    search(nextQuery, nextOptions) {
      query = nextQuery;
      options = nextOptions;
      begin(null);
    },
    refresh() {
      if (query === "") return;
      begin(current >= 0 ? matches[current] : null);
    },
    next: () => move(1),
    previous: () => move(-1),
    clear() {
      query = "";
      begin(null);
    },
    active: () => query !== "",
    segments(first, last) {
      const out: FindSegment[] = [];
      // Matches are in row order, so find the first one that can reach the range.
      let lo = 0;
      let hi = matches.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const match = matches[mid];
        if (match.row + match.rowCount - 1 < first) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < matches.length && matches[i].row <= last; i++) {
        for (const segment of locate(matches[i])) {
          if (segment.row >= first && segment.row <= last) {
            out.push({ ...segment, current: i === current });
          }
        }
      }
      return out;
    },
    currentRows() {
      if (current < 0) return null;
      const match = matches[current];
      return { first: match.row, last: match.row + match.rowCount - 1 };
    },
  };
}
