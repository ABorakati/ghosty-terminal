import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTerminalFontStack,
  formatFontFamily,
  isNerdFontName,
  parseFontList,
  probeClientFonts,
  sortNerdFonts,
  terminalFontConfig,
  terminalFontKey,
} from "../client/fonts";

const auto = { fontFamily: "", iconFont: "" };

describe("isNerdFontName", () => {
  it.each(["Hack Nerd Font", "JetBrainsMono NFM", "MesloLGS NF", "Symbols Nerd Font Mono", "Fira Code Powerline"])(
    "recognises %s",
    (name) => {
      expect(isNerdFontName(name)).toBe(true);
    },
  );

  it.each(["JetBrains Mono", "Consolas", "Infinity Sans", "Menlo"])("rejects %s", (name) => {
    expect(isNerdFontName(name)).toBe(false);
  });
});

describe("formatFontFamily and parseFontList", () => {
  it("quotes real families, lower-cases generic ones and strips unsafe characters", () => {
    expect(formatFontFamily("Fira Code")).toBe('"Fira Code"');
    expect(formatFontFamily("MONOSPACE")).toBe("monospace");
    expect(formatFontFamily("ui-monospace")).toBe("ui-monospace");
    expect(formatFontFamily(`Evil"; background:url(x)\n`)).toBe('"Evil background:url(x)"');
    expect(formatFontFamily('  "" ')).toBe("");
  });

  it("splits a comma separated stack and drops empty and quoted-empty entries", () => {
    expect(parseFontList(`"Fira Code", 'Hack' , ,monospace,""`)).toEqual(["Fira Code", "Hack", "monospace"]);
    expect(parseFontList("")).toEqual([]);
  });
});

describe("sortNerdFonts", () => {
  it("ranks Symbols Nerd Font Mono first and Propo variants last", () => {
    expect(
      sortNerdFonts([
        "Hack Nerd Font Propo",
        "Hack Nerd Font",
        "Hack NFM",
        "Symbols Nerd Font",
        "Symbols Nerd Font Mono",
        "FiraCode NFP",
      ]),
    ).toEqual([
      "Symbols Nerd Font Mono",
      "Symbols Nerd Font",
      "Hack NFM",
      "Hack Nerd Font",
      "FiraCode NFP",
      "Hack Nerd Font Propo",
    ]);
  });

  it("does not mutate its input", () => {
    const input = ["b", "a"];
    sortNerdFonts(input);
    expect(input).toEqual(["b", "a"]);
  });
});

describe("buildTerminalFontStack", () => {
  it("starts with the default coding fonts and ends with symbols, emoji and monospace", () => {
    const stack = buildTerminalFontStack(auto).split(", ");
    expect(stack[0]).toBe('"JetBrains Mono"');
    expect(stack).toContain('"Symbols Nerd Font Mono"');
    expect(stack.at(-1)).toBe("monospace");
    expect(stack.indexOf('"Symbols Nerd Font Mono"')).toBeGreaterThan(stack.indexOf('"Liberation Mono"'));
    expect(stack.indexOf('"Segoe UI Emoji"')).toBeGreaterThan(stack.indexOf('"Symbols Nerd Font"'));
  });

  it("uses the user's primary fonts instead of the defaults", () => {
    const stack = buildTerminalFontStack({ fontFamily: "Iosevka, 'Fira Code'", iconFont: "" });
    expect(stack.startsWith('"Iosevka", "Fira Code", "Symbols Nerd Font Mono"')).toBe(true);
    expect(stack).not.toContain("JetBrains Mono");
  });

  it("places a chosen icon font before the automatic Nerd Font fallbacks", () => {
    const stack = buildTerminalFontStack(
      { fontFamily: "Iosevka", iconFont: "Hack Nerd Font" },
      ["Zed Nerd Font", "Hack Nerd Font"],
    ).split(", ");
    expect(stack.slice(0, 4)).toEqual(['"Iosevka"', '"Hack Nerd Font"', '"Symbols Nerd Font Mono"', '"Symbols Nerd Font"']);
    expect(stack.filter((f) => f === '"Hack Nerd Font"')).toHaveLength(1);
    expect(stack).toContain('"Zed Nerd Font"');
  });

  it("omits every icon font when the icon font is none, in any case", () => {
    const stack = buildTerminalFontStack({ fontFamily: "Iosevka", iconFont: " None " }, ["Hack Nerd Font"]);
    expect(stack).not.toContain("Nerd");
    expect(stack.startsWith('"Iosevka", "Apple Symbols"')).toBe(true);
  });

  it("de-duplicates families case-insensitively, including the trailing generic monospace", () => {
    const stack = buildTerminalFontStack({ fontFamily: "fira code, FIRA CODE, Monospace", iconFont: "none" }).split(", ");
    expect(stack.filter((f) => f.toLowerCase() === '"fira code"')).toHaveLength(1);
    expect(stack.filter((f) => f === "monospace")).toHaveLength(1);
    expect(stack[1]).toBe("monospace");
  });
});

describe("terminalFontConfig and terminalFontKey", () => {
  const base = { ...auto, fontSize: 13, lineHeight: 1.0, fontLigatures: true };

  it("clamps the size and line height and rounds them to sane precision", () => {
    expect(terminalFontConfig({ ...base, fontSize: 3, lineHeight: 0.4 })).toMatchObject({ fontSize: 8, lineHeight: 1 });
    expect(terminalFontConfig({ ...base, fontSize: 99, lineHeight: 5 })).toMatchObject({ fontSize: 32, lineHeight: 2 });
    expect(terminalFontConfig({ ...base, fontSize: 13.6, lineHeight: 1.2345 })).toMatchObject({
      fontSize: 14,
      lineHeight: 1.23,
    });
  });

  it("changes the key when any visible font property changes", () => {
    const key = terminalFontKey(terminalFontConfig(base));
    expect(terminalFontKey(terminalFontConfig(base))).toBe(key);
    expect(terminalFontKey(terminalFontConfig({ ...base, fontSize: 14 }))).not.toBe(key);
    expect(terminalFontKey(terminalFontConfig({ ...base, lineHeight: 1.2 }))).not.toBe(key);
    expect(terminalFontKey(terminalFontConfig({ ...base, fontLigatures: false }))).not.toBe(key);
    expect(terminalFontKey(terminalFontConfig({ ...base, fontFamily: "Iosevka" }))).not.toBe(key);
  });

  it("gives equal keys for sizes that round to the same clamped value", () => {
    expect(terminalFontKey(terminalFontConfig({ ...base, fontSize: 3 }))).toBe(
      terminalFontKey(terminalFontConfig({ ...base, fontSize: 7 })),
    );
  });
});

describe("probeClientFonts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * A canvas whose text widths come from per-family metrics: fixed-advance fonts measure every
   * character the same, proportional fonts make `i` narrow and `W` wide.
   */
  function stubCanvas(installed: Record<string, "mono" | "proportional">) {
    const fallbackAdvance: Record<string, number> = { monospace: 10, serif: 9, "sans-serif": 8 };
    const measure = (font: string, text: string): number => {
      const families = font
        .replace(/^\d+px\s+/, "")
        .split(",")
        .map((part) => part.trim().replace(/^"|"$/g, ""));
      const chosen = families.find((family) => installed[family]);
      if (chosen && installed[chosen] === "mono") return text.length * 11.5;
      const kind = chosen ? "proportional" : "fallback";
      let width = 0;
      for (const char of text) {
        if (kind === "fallback") width += fallbackAdvance[families[families.length - 1]];
        else width += char === "i" || char === "l" ? 4 : char === "W" || char === "m" ? 14 : 8;
      }
      return width;
    };
    const ctx = { font: "", measureText: (text: string) => ({ width: measure(ctx.font, text) }) };
    vi.stubGlobal("document", { createElement: () => ({ getContext: () => ctx }) });
  }

  it("keeps installed monospace and Nerd fonts and drops proportional and missing ones", () => {
    stubCanvas({
      "Fira Code": "mono",
      "Hack Nerd Font": "mono",
      "Cascadia Code": "mono",
      "Symbols Nerd Font": "proportional",
      "Comic Neue": "proportional",
    });
    const catalog = probeClientFonts(["Comic Neue", "Not Installed"]);
    expect(catalog.fonts.map((f) => f.family)).toEqual([
      "Hack Nerd Font",
      "Cascadia Code",
      "Fira Code",
      "Symbols Nerd Font",
    ]);
    expect(catalog.fonts.find((f) => f.family === "Symbols Nerd Font")).toEqual({
      family: "Symbols Nerd Font",
      nerdFont: true,
      monospace: false,
    });
    expect(catalog.nerdFonts).toEqual(["Symbols Nerd Font", "Hack Nerd Font"]);
  });

  it("returns the cached catalog for an identical candidate list", () => {
    stubCanvas({ Hack: "mono" });
    const first = probeClientFonts(["Cache Probe A"]);
    expect(probeClientFonts(["Cache Probe A"])).toBe(first);
    expect(probeClientFonts(["Cache Probe B"])).not.toBe(first);
  });

  it("falls back to name heuristics when no canvas is available", () => {
    vi.stubGlobal("document", { createElement: () => ({ getContext: () => null }) });
    const catalog = probeClientFonts(["Totally Custom Mono", "Custom Nerd Font Propo", "Plain Sans"]);
    const families = catalog.fonts.map((f) => f.family);
    expect(families).toContain("Totally Custom Mono");
    expect(families).toContain("Custom Nerd Font Propo");
    expect(families).not.toContain("Plain Sans");
    expect(catalog.fonts.find((f) => f.family === "Custom Nerd Font Propo")).toMatchObject({
      nerdFont: true,
      monospace: false,
    });
    expect(catalog.nerdFonts).toContain("Custom Nerd Font Propo");
  });

  it("does not throw without a document at all", () => {
    expect(() => probeClientFonts(["No Document Mono"])).not.toThrow();
  });
});
