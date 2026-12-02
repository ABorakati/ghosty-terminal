import { describe, expect, it } from "vitest";
import {
  createFinder,
  type FindOptions,
  type FindRow,
  type FindSource,
  type FindStatus,
  MAX_MATCHES,
} from "../client/terminal-find";

interface Row {
  text: string;
  /** Column spans for each character; defaults to one column per character. */
  spans?: Array<[number, number]>;
  continuesAbove?: boolean;
}

function sourceOf(scrollback: Row[], screen: Row[]): FindSource {
  const all = () => [...scrollback, ...screen];
  return {
    scrollbackLength: () => scrollback.length,
    screenRows: () => screen.length,
    readRow(row, withColumns): FindRow | null {
      const entry = all()[row];
      if (!entry) return null;
      if (!withColumns) return { text: entry.text };
      const spans = entry.spans ?? [...entry.text].map((_, index): [number, number] => [index, index + 1]);
      return { text: entry.text, starts: spans.map((s) => s[0]), ends: spans.map((s) => s[1]) };
    },
    continuesAbove: (row) => all()[row]?.continuesAbove ?? false,
  };
}

const rows = (...texts: string[]): Row[] => texts.map((text) => ({ text }));
const plain: FindOptions = { caseSensitive: false, regex: false };

function harness(source: FindSource) {
  const statuses: FindStatus[] = [];
  const queue: Array<() => void> = [];
  const counters = { reveals: 0, matches: 0 };
  const finder = createFinder(source, {
    schedule: (task) => queue.push(task),
    onStatus: (status) => statuses.push(status),
    onReveal: () => {
      counters.reveals++;
    },
    onMatches: () => {
      counters.matches++;
    },
  });
  const settle = () => {
    for (let guard = 0; queue.length > 0 && guard < 1000; guard++) (queue.shift() as () => void)();
  };
  const last = () => statuses[statuses.length - 1];
  return { finder, statuses, queue, counters, settle, last };
}

describe("createFinder", () => {
  it("finds matches case-insensitively and lands on the newest one", () => {
    const h = harness(sourceOf(rows("Error one", "ok"), rows("error two", "none")));
    h.finder.search("ERROR", plain);
    h.settle();
    expect(h.last()).toEqual({ state: "done", total: 2, current: 2, capped: false });
    expect(h.finder.currentRows()).toEqual({ first: 2, last: 2 });
    expect(h.counters.reveals).toBe(1);
  });

  it("honours case sensitivity", () => {
    const h = harness(sourceOf([], rows("Foo foo FOO")));
    h.finder.search("foo", { caseSensitive: true, regex: false });
    h.settle();
    expect(h.last()).toMatchObject({ state: "done", total: 1 });
  });

  it("treats regex metacharacters literally unless regex mode is on", () => {
    const h = harness(sourceOf([], rows("a.b axb (x) [y]")));
    h.finder.search("a.b", plain);
    h.settle();
    expect(h.last()).toMatchObject({ total: 1 });
    h.finder.search("(x)", plain);
    h.settle();
    expect(h.last()).toMatchObject({ state: "done", total: 1 });
    h.finder.search("[y]", plain);
    h.settle();
    expect(h.last()).toMatchObject({ state: "done", total: 1 });
    h.finder.search("a.b", { caseSensitive: false, regex: true });
    h.settle();
    expect(h.last()).toMatchObject({ total: 2 });
  });

  it("reports an invalid regex instead of throwing, and drops earlier highlights", () => {
    const h = harness(sourceOf([], rows("some (text")));
    h.finder.search("text", plain);
    h.settle();
    expect(h.finder.segments(0, 0)).toHaveLength(1);
    expect(() => h.finder.search("(", { caseSensitive: false, regex: true })).not.toThrow();
    const status = h.last();
    expect(status.state).toBe("invalid");
    expect(status.state === "invalid" && status.message.length > 0).toBe(true);
    expect(h.finder.segments(0, 0)).toEqual([]);
    expect(h.finder.currentRows()).toBeNull();
  });

  it("skips zero-length regex matches without looping forever", () => {
    const h = harness(sourceOf([], rows("baaac")));
    h.finder.search("a*", { caseSensitive: false, regex: true });
    h.settle();
    expect(h.last()).toMatchObject({ state: "done", total: 1 });
    expect(h.finder.segments(0, 0)).toEqual([{ row: 0, column: 1, endColumn: 4, current: true }]);
  });

  it("joins soft-wrapped screen rows so a match can cross the break", () => {
    const screen: Row[] = [{ text: "say hel" }, { text: "lo world", continuesAbove: true }, { text: "next" }];
    const h = harness(sourceOf([], screen));
    h.finder.search("hello", plain);
    h.settle();
    expect(h.last()).toMatchObject({ total: 1 });
    expect(h.finder.currentRows()).toEqual({ first: 0, last: 1 });
    expect(h.finder.segments(0, 2)).toEqual([
      { row: 0, column: 4, endColumn: 7, current: true },
      { row: 1, column: 0, endColumn: 2, current: true },
    ]);
  });

  it("does not join scrollback rows, which carry no wrap information", () => {
    const scrollback: Row[] = [{ text: "say hel" }, { text: "lo world", continuesAbove: true }];
    const h = harness(sourceOf(scrollback, rows("tail")));
    h.finder.search("hello", plain);
    h.settle();
    expect(h.last()).toMatchObject({ state: "done", total: 0, current: 0 });
  });

  it("ignores trailing blanks that pad a row", () => {
    const h = harness(sourceOf([], rows("word      ")));
    h.finder.search("   ", plain);
    h.settle();
    expect(h.last()).toMatchObject({ total: 0 });
  });

  it("maps wide characters to their real columns", () => {
    const wide: Row = {
      text: "ab漢字cd",
      spans: [
        [0, 1],
        [1, 2],
        [2, 4],
        [4, 6],
        [6, 7],
        [7, 8],
      ],
    };
    const h = harness(sourceOf([], [wide]));
    h.finder.search("字c", plain);
    h.settle();
    expect(h.finder.segments(0, 0)).toEqual([{ row: 0, column: 4, endColumn: 7, current: true }]);
  });

  it("stops at MAX_MATCHES and says so", () => {
    const h = harness(sourceOf(rows(...Array.from({ length: MAX_MATCHES + 500 }, () => "x")), rows("x")));
    h.finder.search("x", plain);
    h.settle();
    expect(h.last()).toEqual({ state: "done", total: MAX_MATCHES, current: MAX_MATCHES, capped: true });
  });

  it("scans in slices and reports progress while searching", () => {
    const h = harness(sourceOf(rows(...Array.from({ length: 1200 }, (_, n) => `line ${n}`)), rows("line end")));
    h.finder.search("line", plain);
    expect(h.last()).toMatchObject({ state: "searching" });
    expect(h.queue).toHaveLength(1);
    h.settle();
    expect(h.last()).toMatchObject({ state: "done", total: 1201 });
  });

  it("abandons a scan that a newer search replaced", () => {
    const h = harness(sourceOf(rows(...Array.from({ length: 1200 }, () => "aa bb")), rows("aa bb")));
    h.finder.search("aa", plain);
    const stale = h.queue.splice(0);
    h.finder.search("bb", plain);
    h.settle();
    const status = h.last();
    for (const task of stale) task();
    h.settle();
    expect(h.last()).toEqual(status);
    expect(h.last()).toMatchObject({ state: "done", total: 1201 });
  });

  it("wraps around with next and previous", () => {
    const h = harness(sourceOf([], rows("t one", "t two", "t three")));
    h.finder.search("t ", plain);
    h.settle();
    expect(h.last()).toMatchObject({ current: 3, total: 3 });
    h.finder.next();
    expect(h.last()).toMatchObject({ current: 1 });
    h.finder.previous();
    expect(h.last()).toMatchObject({ current: 3 });
    h.finder.previous();
    expect(h.last()).toMatchObject({ current: 2 });
  });

  it("does nothing on next and previous when nothing matched", () => {
    const h = harness(sourceOf([], rows("abc")));
    h.finder.search("zzz", plain);
    h.settle();
    const count = h.statuses.length;
    h.finder.next();
    h.finder.previous();
    expect(h.statuses).toHaveLength(count);
  });

  it("keeps the current match on refresh when new output appears below it", () => {
    const screen = rows("hit a", "hit b", "hit c");
    const h = harness(sourceOf([], screen));
    h.finder.search("hit", plain);
    h.settle();
    h.finder.previous();
    expect(h.last()).toMatchObject({ current: 2 });
    screen.push({ text: "hit d" });
    h.finder.refresh();
    h.settle();
    expect(h.last()).toMatchObject({ total: 4, current: 2 });
  });

  it("goes idle and clears highlights on clear", () => {
    const h = harness(sourceOf([], rows("find me")));
    h.finder.search("find", plain);
    h.settle();
    expect(h.finder.active()).toBe(true);
    h.finder.clear();
    expect(h.last()).toEqual({ state: "idle" });
    expect(h.finder.active()).toBe(false);
    expect(h.finder.segments(0, 10)).toEqual([]);
    h.finder.refresh();
    expect(h.last()).toEqual({ state: "idle" });
  });

  it("returns only the segments inside the requested row range, marking the current one", () => {
    const h = harness(sourceOf(rows("m0", "none", "m2"), rows("m3", "m4")));
    h.finder.search("m", plain);
    h.settle();
    expect(h.finder.segments(2, 3).map((s) => [s.row, s.current])).toEqual([
      [2, false],
      [3, false],
    ]);
    expect(h.finder.segments(4, 4)).toEqual([{ row: 4, column: 0, endColumn: 1, current: true }]);
    expect(h.finder.segments(5, 9)).toEqual([]);
  });
});
