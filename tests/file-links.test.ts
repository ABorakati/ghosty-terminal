import { describe, expect, it, vi } from "vitest";
import { createResolveCache, findFileCandidates, type ResolvedFile } from "../client/file-links";

describe("findFileCandidates", () => {
  it("finds a path with a line and column and reports its columns", () => {
    const line = "error in src/app.ts:12:5 here";
    const [hit, ...rest] = findFileCandidates(line);
    expect(rest).toEqual([]);
    expect(hit).toEqual({ start: 9, end: 24, text: "src/app.ts:12:5" });
    expect(line.slice(hit.start, hit.end)).toBe(hit.text);
  });

  it("supports the (line,col) form", () => {
    expect(findFileCandidates("x.cs(10, 4): error")[0].text).toBe("x.cs(10, 4)");
    expect(findFileCandidates("x.cs(10): error")[0].text).toBe("x.cs(10)");
  });

  it("finds Windows and home-relative paths", () => {
    expect(findFileCandidates("at C:\\proj\\lib.rs:3")[0].text).toBe("C:\\proj\\lib.rs:3");
    expect(findFileCandidates("see ~/notes/todo.md now")[0].text).toBe("~/notes/todo.md");
    expect(findFileCandidates("run ./scripts/run.sh")[0].text).toBe("./scripts/run.sh");
  });

  it("leaves trailing sentence punctuation out of the match", () => {
    expect(findFileCandidates("Open README.md.")[0].text).toBe("README.md");
    expect(findFileCandidates("Edited lib/util.ts, then")[0].text).toBe("lib/util.ts");
  });

  it("keeps the whole match when a line number follows", () => {
    expect(findFileCandidates("a/b.ts:7.")[0].text).toBe("a/b.ts:7");
  });

  it("does not report URLs, or fragments inside longer paths", () => {
    expect(findFileCandidates("fetch https://example.com/a/b.ts now")).toEqual([]);
    expect(findFileCandidates("user@host:/var/log/x.log")).toEqual([]);
  });

  it("rejects numbers, versions and bare words without a known extension", () => {
    expect(findFileCandidates("took 1.25s on v1.2.3 e.g. today README Makefile")).toEqual([]);
    expect(findFileCandidates("file.unknownext")).toEqual([]);
  });

  it("accepts an extensionless name when it contains a directory separator", () => {
    expect(findFileCandidates("cd src/components")[0].text).toBe("src/components");
  });

  it("returns candidates in order and caps them per row", () => {
    const row = Array.from({ length: 12 }, (_, n) => `f${n}.ts`).join(" ");
    const found = findFileCandidates(row);
    expect(found).toHaveLength(8);
    expect(found.map((c) => c.text)).toEqual(Array.from({ length: 8 }, (_, n) => `f${n}.ts`));
    expect(found[1].start).toBeGreaterThan(found[0].end - 1);
  });

  it("gives independent results for repeated calls on the same global regex", () => {
    expect(findFileCandidates("a.ts b.ts")).toHaveLength(2);
    expect(findFileCandidates("a.ts b.ts")).toHaveLength(2);
  });
});

describe("createResolveCache", () => {
  const file: ResolvedFile = { path: "/x/a.ts", isDirectory: false };

  it("answers repeats from the cache until the ttl passes", async () => {
    let clock = 0;
    const resolve = vi.fn(async () => file);
    const cached = createResolveCache(resolve, 5000, () => clock);
    expect(await cached("a.ts")).toBe(file);
    clock = 4999;
    await cached("a.ts");
    expect(resolve).toHaveBeenCalledTimes(1);
    clock = 5000;
    await cached("a.ts");
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("shares one lookup between concurrent callers", async () => {
    const resolve = vi.fn(async () => file);
    const cached = createResolveCache(resolve, 5000, () => 0);
    await Promise.all([cached("a.ts"), cached("a.ts"), cached("a.ts")]);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("remembers that a file does not exist", async () => {
    const resolve = vi.fn(async () => null);
    const cached = createResolveCache(resolve, 5000, () => 0);
    expect(await cached("nope.ts")).toBeNull();
    expect(await cached("nope.ts")).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("forgets a failed lookup so a later hover retries", async () => {
    const resolve = vi.fn<(candidate: string) => Promise<ResolvedFile | null>>();
    resolve.mockRejectedValueOnce(new Error("daemon unreachable")).mockResolvedValueOnce(file);
    const cached = createResolveCache(resolve, 5000, () => 0);
    expect(await cached("a.ts")).toBeNull();
    expect(await cached("a.ts")).toBe(file);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("keys the cache by candidate text", async () => {
    const resolve = vi.fn(async (candidate: string) => ({ path: candidate, isDirectory: false }));
    const cached = createResolveCache(resolve, 5000, () => 0);
    expect((await cached("a.ts"))?.path).toBe("a.ts");
    expect((await cached("b.ts"))?.path).toBe("b.ts");
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});
