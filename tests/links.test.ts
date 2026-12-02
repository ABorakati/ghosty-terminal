import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { candidatePaths, parseLinkText, resolveLink } from "../server/links";

const WINDOWS = process.platform === "win32";

describe("parseLinkText", () => {
  it.each([
    ["src/app.ts:12", { target: "src/app.ts", line: 12 }],
    ["src/app.ts:12:5", { target: "src/app.ts", line: 12, column: 5 }],
    ["src/app.ts(12)", { target: "src/app.ts", line: 12 }],
    ["src/app.ts(12, 5)", { target: "src/app.ts", line: 12, column: 5 }],
    ["src/app.ts#L12", { target: "src/app.ts", line: 12 }],
    ["src/app.ts#L12C3", { target: "src/app.ts", line: 12, column: 3 }],
    ["src/app.ts#L12-L20", { target: "src/app.ts", line: 12 }],
    ["C:\\proj\\app.ts:7:2", { target: "C:\\proj\\app.ts", line: 7, column: 2 }],
    ["plain.txt", { target: "plain.txt" }],
  ])("parses %s", (raw, expected) => {
    expect(parseLinkText(raw)).toEqual(expected);
  });

  it("strips surrounding quotes, brackets and trailing sentence punctuation", () => {
    expect(parseLinkText('"src/app.ts:3",')).toEqual({ target: "src/app.ts", line: 3 });
    expect(parseLinkText("(src/app.ts:3)")).toEqual({ target: "src/app.ts", line: 3 });
    expect(parseLinkText("[src/app.ts]")).toEqual({ target: "src/app.ts" });
    expect(parseLinkText("<src/app.ts>")).toEqual({ target: "src/app.ts" });
    expect(parseLinkText("src/app.ts.")).toEqual({ target: "src/app.ts" });
    expect(parseLinkText("src/app.ts:12:")).toEqual({ target: "src/app.ts", line: 12 });
  });

  it("keeps a trailing dot that belongs to a path such as `..` or `dir/.`", () => {
    expect(parseLinkText("..")).toEqual({ target: ".." });
    expect(parseLinkText("src/.")).toEqual({ target: "src/." });
  });

  it("keeps balanced trailing brackets but strips an unbalanced one", () => {
    expect(parseLinkText("foo(bar).ts")).toEqual({ target: "foo(bar).ts" });
    expect(parseLinkText("dir(1)/file(2)")).toEqual({ target: "dir(1)/file", line: 2 });
    expect(parseLinkText("f(a)")).toEqual({ target: "f(a)" });
  });

  it("does not read a drive letter followed by digits as a file with a line number", () => {
    expect(parseLinkText("C:12")).toEqual({ target: "C:12" });
  });

  it("drops a zero line and column instead of reporting them", () => {
    expect(parseLinkText("a.ts:0")).toEqual({ target: "a.ts" });
    expect(parseLinkText("a.ts:5:0")).toEqual({ target: "a.ts", line: 5 });
  });

  it("does not treat a bare number as a line suffix of nothing", () => {
    expect(parseLinkText(":12")).toEqual({ target: ":12" });
  });

  it("rejects empty text, wrapper-only text and NUL bytes", () => {
    expect(parseLinkText("")).toBeNull();
    expect(parseLinkText("   ")).toBeNull();
    expect(parseLinkText('""')).toBeNull();
    expect(parseLinkText("a\0b.ts")).toBeNull();
  });
});

describe("candidatePaths", () => {
  const workspaceDir = path.resolve("workspace");
  const cwd = path.resolve("workspace", "sub");
  const startCwd = path.resolve("elsewhere");

  it("tries the shell cwd, then the start cwd, then the workspace, without duplicates", () => {
    expect(candidatePaths("x.ts", { cwd, startCwd, workspaceDir })).toEqual([
      path.resolve(cwd, "x.ts"),
      path.resolve(startCwd, "x.ts"),
      path.resolve(workspaceDir, "x.ts"),
    ]);
    expect(candidatePaths("x.ts", { cwd: workspaceDir, startCwd: workspaceDir, workspaceDir })).toEqual([
      path.resolve(workspaceDir, "x.ts"),
    ]);
    expect(candidatePaths("x.ts", { workspaceDir })).toEqual([path.resolve(workspaceDir, "x.ts")]);
  });

  it("also tries the path without the a/ or b/ prefix that `git diff` prints", () => {
    expect(candidatePaths("a/src/x.ts", { workspaceDir })).toEqual([
      path.resolve(workspaceDir, "a/src/x.ts"),
      path.resolve(workspaceDir, "src/x.ts"),
    ]);
    expect(candidatePaths("b\\src\\x.ts", { workspaceDir })).toContain(path.resolve(workspaceDir, "src\\x.ts"));
  });

  it("returns an absolute path as is, whatever the context", () => {
    const absolute = path.resolve("some", "file.ts");
    expect(candidatePaths(absolute, { cwd, workspaceDir })).toEqual([absolute]);
  });

  it("expands a leading ~ to the home directory", () => {
    expect(candidatePaths("~/notes.md", { workspaceDir })).toEqual([path.join(homedir(), "/notes.md")]);
    expect(candidatePaths("~", { workspaceDir })).toEqual([path.join(homedir(), "")]);
  });

  it("does not expand ~user", () => {
    expect(candidatePaths("~user/x", { workspaceDir })).toEqual([path.resolve(workspaceDir, "~user/x")]);
  });

  it.skipIf(WINDOWS)("converts a file URL and decodes percent escapes", () => {
    expect(candidatePaths("file:///tmp/a%20b.txt", { workspaceDir })).toEqual(["/tmp/a b.txt"]);
  });

  it.runIf(WINDOWS)("converts a file URL with a drive letter", () => {
    expect(candidatePaths("file:///C:/tmp/a%20b.txt", { workspaceDir })).toEqual(["C:\\tmp\\a b.txt"]);
  });

  it.runIf(WINDOWS)("maps a Git Bash style /c/ path to a drive path first", () => {
    const [first] = candidatePaths("/c/Users/me/x.ts", { workspaceDir });
    expect(first).toBe("C:/Users/me/x.ts");
  });

  it("returns no candidates for a file URL it cannot convert", () => {
    expect(candidatePaths("file://%zz", { workspaceDir })).toEqual([]);
  });
});

describe("resolveLink", () => {
  let root: string;
  let workspaceDir: string;
  let shellDir: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "ghosty-links-")));
    workspaceDir = path.join(root, "workspace");
    shellDir = path.join(root, "shell");
    mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
    mkdirSync(path.join(shellDir, "src"), { recursive: true });
    writeFileSync(path.join(workspaceDir, "src", "only-workspace.ts"), "");
    writeFileSync(path.join(workspaceDir, "src", "both.ts"), "");
    writeFileSync(path.join(shellDir, "src", "both.ts"), "");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves a file relative to the workspace and carries the line and column", async () => {
    const result = await resolveLink("src/only-workspace.ts:9:4", { workspaceDir });
    expect(result).toEqual({
      path: path.join(workspaceDir, "src", "only-workspace.ts"),
      isDirectory: false,
      line: 9,
      column: 4,
    });
  });

  it("prefers the shell's cwd over the workspace", async () => {
    const result = await resolveLink("src/both.ts", { cwd: shellDir, workspaceDir });
    expect(result?.path).toBe(path.join(shellDir, "src", "both.ts"));
  });

  it("falls back to the workspace when the file is absent from the cwd", async () => {
    const result = await resolveLink("src/only-workspace.ts", { cwd: shellDir, workspaceDir });
    expect(result?.path).toBe(path.join(workspaceDir, "src", "only-workspace.ts"));
  });

  it("recognises directories", async () => {
    const result = await resolveLink("src", { workspaceDir });
    expect(result).toEqual({ path: path.join(workspaceDir, "src"), isDirectory: true });
  });

  it("resolves a git-diff style a/ path to the real file", async () => {
    const result = await resolveLink("a/src/only-workspace.ts", { workspaceDir });
    expect(result?.path).toBe(path.join(workspaceDir, "src", "only-workspace.ts"));
  });

  it("returns null for a missing file and for unparseable text", async () => {
    expect(await resolveLink("src/missing.ts:3", { workspaceDir })).toBeNull();
    expect(await resolveLink("", { workspaceDir })).toBeNull();
  });
});
