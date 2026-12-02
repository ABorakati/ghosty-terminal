import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandTerminalKeys, OscEventTracker, stripAnsi } from "../server/osc-events";

interface Recorded {
  notifications: Array<[string, string]>;
  finished: Array<[number, number]>;
  changes: number;
}

function track(): { tracker: OscEventTracker; seen: Recorded } {
  const seen: Recorded = { notifications: [], finished: [], changes: 0 };
  const tracker = new OscEventTracker({
    onNotification: (title, body) => seen.notifications.push([title, body]),
    onCommandFinished: (code, duration) => seen.finished.push([code, duration]),
    onChange: () => {
      seen.changes++;
    },
  });
  return { tracker, seen };
}

const bytes = (text: string) => Buffer.from(text, "utf8");

describe("OscEventTracker titles", () => {
  it("reads OSC 0 and OSC 2 titles terminated by BEL or ST", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]0;first\x07"));
    expect(tracker.title).toBe("first");
    tracker.feed(bytes("\x1b]2;second\x1b\\"));
    expect(tracker.title).toBe("second");
    expect(seen.changes).toBe(2);
  });

  it("reports onChange only when the title actually changes", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]2;same\x07\x1b]2;same\x07"));
    expect(seen.changes).toBe(1);
  });

  it("clears the title when the sequence carries none", () => {
    const { tracker } = track();
    tracker.feed(bytes("\x1b]2;named\x07\x1b]2;\x07"));
    expect(tracker.title).toBeNull();
  });

  it("decodes multibyte titles", () => {
    const { tracker } = track();
    tracker.feed(bytes("\x1b]0;naïve ✓\x07"));
    expect(tracker.title).toBe("naïve ✓");
  });

  it("produces the same result wherever the stream is split into chunks", () => {
    const stream = bytes("noise\x1b]0;héllo wörld\x07more\x1b]2;two\x1b\\\x1b]133;C\x07\x1b]133;D;3\x07");
    for (let cut = 1; cut < stream.length; cut++) {
      const { tracker, seen } = track();
      tracker.feed(stream.subarray(0, cut));
      tracker.feed(stream.subarray(cut));
      expect(tracker.title, `cut at ${cut}`).toBe("two");
      expect(seen.finished.map(([code]) => code), `cut at ${cut}`).toEqual([3]);
    }
  });

  it("survives a split in the middle of a multibyte character", () => {
    const stream = bytes("\x1b]2;✓ done\x07");
    const split = stream.indexOf(0xe2) + 1;
    const { tracker } = track();
    tracker.feed(stream.subarray(0, split));
    tracker.feed(stream.subarray(split));
    expect(tracker.title).toBe("✓ done");
  });

  it("holds a lone trailing ESC until the next chunk completes the introducer", () => {
    const { tracker } = track();
    tracker.feed(bytes("text\x1b"));
    tracker.feed(bytes("]2;late\x07"));
    expect(tracker.title).toBe("late");
  });

  it("holds an ESC at the end of a title so a split ST still terminates it", () => {
    const { tracker } = track();
    tracker.feed(bytes("\x1b]2;split st\x1b"));
    expect(tracker.title).toBeNull();
    tracker.feed(bytes("\\after"));
    expect(tracker.title).toBe("split st");
  });

  it("lets another escape sequence cancel an unterminated one", () => {
    const { tracker } = track();
    tracker.feed(bytes("\x1b]0;abandoned\x1b[31m\x1b]2;real\x07"));
    expect(tracker.title).toBe("real");
  });

  it("drops an oversized sequence and still parses the next one", () => {
    const { tracker } = track();
    tracker.feed(bytes(`\x1b]2;${"a".repeat(20_000)}`));
    expect(tracker.title).toBeNull();
    tracker.feed(bytes("\x1b]2;after\x07"));
    expect(tracker.title).toBe("after");
  });

  it("accepts a plain Uint8Array that is a view into a larger buffer", () => {
    const backing = bytes("xxxx\x1b]2;view\x07yyyy");
    const { tracker } = track();
    tracker.feed(new Uint8Array(backing.buffer, backing.byteOffset + 4, 9));
    expect(tracker.title).toBe("view");
  });
});

describe("OscEventTracker command state (OSC 133)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports exit code and duration when a running command finishes", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]133;C\x07"));
    expect(tracker.commandRunning).toBe(true);
    expect(tracker.commandStartedAt).toBe(1_000_000);
    vi.setSystemTime(1_004_500);
    tracker.feed(bytes("\x1b]133;D;2\x07"));
    expect(seen.finished).toEqual([[2, 4500]]);
    expect(tracker.commandRunning).toBe(false);
    expect(tracker.commandStartedAt).toBeNull();
    expect(tracker.lastExitCode).toBe(2);
  });

  it("ignores a finish mark without a start mark but remembers the exit code", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]133;D;7\x07"));
    expect(seen.finished).toEqual([]);
    expect(tracker.lastExitCode).toBe(7);
  });

  it("treats a missing or malformed exit code as 0 and accepts negative codes", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]133;C\x07\x1b]133;D\x07"));
    tracker.feed(bytes("\x1b]133;C\x07\x1b]133;D;abc\x07"));
    tracker.feed(bytes("\x1b]133;C\x07\x1b]133;D;-1\x07"));
    expect(seen.finished.map(([code]) => code)).toEqual([0, 0, -1]);
  });

  it("clears the running state when the next prompt starts", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]133;C\x07"));
    const before = seen.changes;
    tracker.feed(bytes("\x1b]133;A\x07"));
    expect(tracker.commandRunning).toBe(false);
    expect(seen.changes).toBe(before + 1);
    expect(seen.finished).toEqual([]);
  });

  it("ignores unknown 133 marks", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]133;Z\x07"));
    expect(seen.changes).toBe(0);
  });
});

describe("OscEventTracker notifications", () => {
  it("turns OSC 9 into a title-less notification", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]9;Build finished\x07"));
    expect(seen.notifications).toEqual([["", "Build finished"]]);
  });

  it("ignores empty OSC 9 and ConEmu control commands such as the progress bar", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]9;\x07\x1b]9;   \x07\x1b]9;4;1;50\x07\x1b]9;12\x07\x1b]9;9;C:\\dir\x07"));
    expect(seen.notifications).toEqual([]);
    tracker.feed(bytes("\x1b]9;13 apples\x07"));
    expect(seen.notifications).toEqual([["", "13 apples"]]);
  });

  it("parses rxvt-unicode OSC 777 and keeps semicolons in the body", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]777;notify;Title;one;two;three\x07"));
    tracker.feed(bytes("\x1b]777;other;x;y\x07\x1b]777;notify;;\x07"));
    expect(seen.notifications).toEqual([["Title", "one;two;three"]]);
  });

  it("assembles an OSC 99 notification from chunks with d=0", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]99;i=1:d=0:p=title;Hello \x07"));
    expect(seen.notifications).toEqual([]);
    tracker.feed(bytes("\x1b]99;i=1:d=0:p=title;World\x07"));
    tracker.feed(bytes("\x1b]99;i=1:p=body;the body\x07"));
    expect(seen.notifications).toEqual([["Hello World", "the body"]]);
  });

  it("keeps notifications with different ids apart", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]99;i=a:d=0:p=title;A\x07\x1b]99;i=b:d=0:p=title;B\x07"));
    tracker.feed(bytes("\x1b]99;i=b:p=body;bee\x07\x1b]99;i=a:p=body;ay\x07"));
    expect(seen.notifications).toEqual([
      ["B", "bee"],
      ["A", "ay"],
    ]);
  });

  it("decodes base64 payloads (e=1) and defaults to a title payload", () => {
    const { tracker, seen } = track();
    const encoded = Buffer.from("héllo", "utf8").toString("base64");
    tracker.feed(bytes(`\x1b]99;e=1;${encoded}\x07`));
    expect(seen.notifications).toEqual([["héllo", ""]]);
  });

  it("ignores OSC 99 payload kinds other than title and body", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]99;i=1:p=close;\x07\x1b]99;i=1:p=icon;x\x07"));
    expect(seen.notifications).toEqual([]);
  });

  it("evicts the oldest incomplete notification after 16 pending ids", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]99;i=first:d=0:p=title;gone\x07"));
    for (let n = 0; n < 16; n++) tracker.feed(bytes(`\x1b]99;i=n${n}:d=0:p=title;x\x07`));
    tracker.feed(bytes("\x1b]99;i=first:p=body;tail\x07"));
    expect(seen.notifications).toEqual([["", "tail"]]);
  });

  it("clips very long notification text", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes(`\x1b]9;${"z".repeat(5000)}\x07`));
    expect(seen.notifications[0][1]).toHaveLength(4096);
  });

  it("does not deliver a notification until the terminator arrives", () => {
    const { tracker, seen } = track();
    tracker.feed(bytes("\x1b]9;pending"));
    expect(seen.notifications).toEqual([]);
    tracker.feed(bytes(" text\x07"));
    expect(seen.notifications).toEqual([["", "pending text"]]);
  });
});

describe("stripAnsi", () => {
  it("removes CSI, OSC (BEL and ST) and single-character escapes", () => {
    expect(stripAnsi("\x1b[1;31mred\x1b[0m \x1b]0;title\x07text\x1b]8;;http://x\x1b\\link\x1b(Bz\x1bM")).toBe(
      "red textlinkz",
    );
  });

  it("removes DCS/APC strings and an unterminated OSC at the end", () => {
    expect(stripAnsi("a\x1bPq#0;2\x1b\\b\x1b_Gi=1;AAA\x1b\\c\x1b]0;cut off")).toBe("abc");
  });

  it("lets a bare CR overwrite the line, keeping the last non-empty segment", () => {
    expect(stripAnsi("progress 10%\rprogress 100%\r\nnext")).toBe("progress 100%\nnext");
    expect(stripAnsi("a\rb\r")).toBe("b");
  });

  it("drops control characters but keeps tabs and newlines", () => {
    expect(stripAnsi("a\tb\nc\x00\x07\x7fd")).toBe("a\tb\ncd");
  });
});

describe("expandTerminalKeys", () => {
  it.each([
    ["Enter", "\r"],
    ["Tab", "\t"],
    ["Escape", "\x1b"],
    ["Space", " "],
    ["BSpace", "\x7f"],
    ["C-c", "\x03"],
    ["C-D", "\x04"],
    ["C-[", "\x1b"],
    ["C-?", "\x7f"],
    ["C-Space", "\x00"],
    ["C-BSpace", "\x08"],
    ["M-x", "\x1bx"],
    ["M-Enter", "\x1b\r"],
    ["S-Tab", "\x1b[Z"],
    ["M-S-Tab", "\x1b\x1b[Z"],
    ["S-a", "A"],
    ["Up", "\x1b[A"],
    ["C-Left", "\x1b[1;5D"],
    ["M-Right", "\x1b[1;3C"],
    ["C-S-Home", "\x1b[1;6H"],
    ["Delete", "\x1b[3~"],
    ["S-PageUp", "\x1b[5;2~"],
    ["F1", "\x1bOP"],
    ["S-F2", "\x1b[1;2Q"],
    ["F5", "\x1b[15~"],
    ["C-F12", "\x1b[24;5~"],
  ])("encodes %s", (key, expected) => {
    expect(expandTerminalKeys(key)).toBe(expected);
  });

  it("passes ordinary text through unchanged", () => {
    expect(expandTerminalKeys("npm test")).toBe("npm test");
    expect(expandTerminalKeys("Enter a value")).toBe("Enter a value");
    expect(expandTerminalKeys("")).toBe("");
  });

  it("passes unsupported modifier combinations through unchanged", () => {
    expect(expandTerminalKeys("C-Tab")).toBe("C-Tab");
    expect(expandTerminalKeys("C-Enter")).toBe("C-Enter");
    expect(expandTerminalKeys("C-1")).toBe("C-1");
  });

  it("never expands when literal is set", () => {
    expect(expandTerminalKeys("Enter", true)).toBe("Enter");
    expect(expandTerminalKeys("C-c", true)).toBe("C-c");
    expect(expandTerminalKeys("Enter", false)).toBe("\r");
  });
});
