import { describe, expect, it } from "vitest";
import { splitArgs } from "../server/shells";

describe("splitArgs", () => {
  it("splits on runs of whitespace", () => {
    expect(splitArgs("-NoLogo   -NoProfile\t-Command\nfoo")).toEqual(["-NoLogo", "-NoProfile", "-Command", "foo"]);
  });

  it("returns nothing for empty or blank input", () => {
    expect(splitArgs("")).toEqual([]);
    expect(splitArgs("  \t ")).toEqual([]);
  });

  it("groups double-quoted words and strips the quotes", () => {
    expect(splitArgs('-c "echo hello world" --login')).toEqual(["-c", "echo hello world", "--login"]);
  });

  it("keeps an empty quoted string as an empty argument", () => {
    expect(splitArgs('a "" b')).toEqual(["a", "", "b"]);
  });

  it("joins quoted and unquoted parts of one word", () => {
    expect(splitArgs('--dir="C:\\Program Files\\x" next')).toEqual(["--dir=C:\\Program Files\\x", "next"]);
  });

  it("treats an escaped quote inside quotes as a literal quote", () => {
    expect(splitArgs('-c "say \\"hi\\""')).toEqual(["-c", 'say "hi"']);
  });

  it("keeps a backslash literal when it is not followed by a quote or is outside quotes", () => {
    expect(splitArgs('C:\\dir\\file "a\\b" \\"x')).toEqual(["C:\\dir\\file", "a\\b", '\\x']);
  });

  it("closes an unterminated quote at the end of input", () => {
    expect(splitArgs('-c "unterminated value')).toEqual(["-c", "unterminated value"]);
  });
});
