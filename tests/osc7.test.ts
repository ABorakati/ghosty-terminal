import { describe, expect, it } from "vitest";
import { Osc7Tracker } from "../server/osc7";

const WINDOWS = process.platform === "win32";
const feedText = (tracker: Osc7Tracker, text: string) => tracker.feed(Buffer.from(text, "utf8"));

describe.skipIf(WINDOWS)("Osc7Tracker (POSIX paths)", () => {
  it("reads a directory terminated by BEL", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]7;file://host/home/me/project\x07");
    expect(tracker.cwd).toBe("/home/me/project");
  });

  it("reads a directory terminated by ST", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]7;file:///srv/app\x1b\\");
    expect(tracker.cwd).toBe("/srv/app");
  });

  it("percent-decodes the path", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]7;file:///tmp/my%20dir/%E2%9C%93\x07");
    expect(tracker.cwd).toBe("/tmp/my dir/✓");
  });

  it("treats an empty path as the root", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]7;file://host\x07");
    expect(tracker.cwd).toBe("/");
  });
});

describe.runIf(WINDOWS)("Osc7Tracker (Windows paths)", () => {
  it("converts a drive path to a Windows path", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]7;file:///C:/Users/me/my%20dir\x07");
    expect(tracker.cwd).toBe("C:\\Users\\me\\my dir");
  });

  it("ignores a POSIX path, which the daemon cannot stat", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]7;file://wsl/home/me\x07");
    expect(tracker.cwd).toBeUndefined();
  });
});

describe("Osc7Tracker stream handling", () => {
  const directory = process.platform === "win32" ? "file:///C:/work/proj" : "file:///work/proj";
  const expected = process.platform === "win32" ? "C:\\work\\proj" : "/work/proj";

  it("gives the same result wherever the stream is split into chunks", () => {
    const stream = Buffer.from(`prompt$ \x1b]7;${directory}\x07ls\r\n`, "utf8");
    for (let cut = 1; cut < stream.length; cut++) {
      const tracker = new Osc7Tracker();
      tracker.feed(stream.subarray(0, cut));
      tracker.feed(stream.subarray(cut));
      expect(tracker.cwd, `cut at ${cut}`).toBe(expected);
    }
  });

  it("handles an ST terminator split between ESC and the backslash", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, `\x1b]7;${directory}\x1b`);
    expect(tracker.cwd).toBeUndefined();
    feedText(tracker, "\\");
    expect(tracker.cwd).toBe(expected);
  });

  it("keeps the last of several directories in one chunk", () => {
    const tracker = new Osc7Tracker();
    const other = process.platform === "win32" ? "file:///D:/other" : "file:///other";
    feedText(tracker, `\x1b]7;${directory}\x07text\x1b]7;${other}\x07`);
    expect(tracker.cwd).toBe(process.platform === "win32" ? "D:\\other" : "/other");
  });

  it("keeps the previous directory when a later sequence is not a file URL or is malformed", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, `\x1b]7;${directory}\x07`);
    feedText(tracker, "\x1b]7;http://example.com/x\x07");
    feedText(tracker, "\x1b]7;file:///bad%ZZ\x07");
    expect(tracker.cwd).toBe(expected);
  });

  it("ignores other OSC sequences", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]0;title\x07\x1b]777;notify;a;b\x07");
    expect(tracker.cwd).toBeUndefined();
  });

  it("drops an unterminated sequence that exceeds the size limit and recovers afterwards", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, `\x1b]7;file:///${"a".repeat(6000)}`);
    expect(tracker.cwd).toBeUndefined();
    feedText(tracker, "tail\x07");
    expect(tracker.cwd).toBeUndefined();
    feedText(tracker, `\x1b]7;${directory}\x07`);
    expect(tracker.cwd).toBe(expected);
  });

  it("does not mistake a non-matching partial introducer for the start of a sequence", () => {
    const tracker = new Osc7Tracker();
    feedText(tracker, "\x1b]");
    feedText(tracker, `0;title\x07\x1b]7;${directory}\x07`);
    expect(tracker.cwd).toBe(expected);
  });
});
