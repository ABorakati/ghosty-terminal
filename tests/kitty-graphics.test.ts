import { describe, expect, it, type Mock, vi } from "vitest";
import {
  createKittyGraphics,
  type KittyGeometry,
  type KittyGraphicsController,
  type KittyImageElement,
  parseKittyCommand,
} from "../client/kitty-graphics";

const ESC = "\x1b";
const apc = (body: string) => `${ESC}_G${body}${ESC}\\`;

/** A PNG signature plus an IHDR chunk header: enough for the dimension probe. */
function pngBase64(width: number, height: number): string {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}

const GEOMETRY: KittyGeometry = {
  columns: 80,
  rows: 24,
  cellWidth: 10,
  cellHeight: 20,
  cursorX: 3,
  cursorY: 5,
  viewportTopRow: 100,
  scrollbackRows: 100,
};

interface Setup {
  geometry: KittyGeometry;
  elements: KittyImageElement[];
  attached: Set<KittyImageElement>;
  replies: string[];
  plain: string[];
  decodeRaw: Mock<(format: 24 | 32, width: number, height: number, bytes: Uint8Array) => string>;
  kitty: KittyGraphicsController;
}

function setup(overrides: Partial<KittyGeometry> = {}, withRawDecoder = true): Setup {
  const geometry = { ...GEOMETRY, ...overrides };
  const elements: KittyImageElement[] = [];
  const attached = new Set<KittyImageElement>();
  const replies: string[] = [];
  const plain: string[] = [];
  const decodeRaw = vi.fn<(format: 24 | 32, width: number, height: number, bytes: Uint8Array) => string>(
    () => "data:image/png;base64,RAW",
  );
  const kitty = createKittyGraphics({
    host: {
      createImage: () => {
        const element: KittyImageElement = { style: {} };
        elements.push(element);
        return element;
      },
      append: (el) => attached.add(el),
      remove: (el) => attached.delete(el),
      ...(withRawDecoder ? { decodeRawToPngDataUrl: decodeRaw } : {}),
    },
    getGeometry: () => geometry,
    onReply: (data) => replies.push(data),
    onPlainText: (text) => plain.push(text),
  });
  return { geometry, elements, attached, replies, plain, decodeRaw, kitty };
}

describe("parseKittyCommand", () => {
  it("splits key=value pairs from the payload", () => {
    expect(parseKittyCommand("a=T,f=100,i=7;QUJD")).toEqual({
      params: { a: "T", f: "100", i: "7" },
      payload: "QUJD",
    });
  });

  it("handles a missing payload, a missing header and malformed pairs", () => {
    expect(parseKittyCommand("a=q,i=1")).toEqual({ params: { a: "q", i: "1" }, payload: "" });
    expect(parseKittyCommand(";abc")).toEqual({ params: {}, payload: "abc" });
    expect(parseKittyCommand("a=T,junk,=x,k=")).toEqual({ params: { a: "T", k: "" }, payload: "" });
  });

  it("keeps semicolons that are part of the base64 payload", () => {
    expect(parseKittyCommand("a=t;AA;BB").payload).toBe("AA;BB");
  });
});

describe("createKittyGraphics transmission and placement", () => {
  it("passes text without graphics through untouched", () => {
    const { kitty, plain } = setup();
    expect(kitty.processText("hello\r\nworld")).toBe("hello\r\nworld");
    expect(plain).toEqual([]);
  });

  it("places a PNG, sizes it from its header and advances the cursor past it", () => {
    const { kitty, elements, attached, replies } = setup();
    // 45x50 px at 10x20 px cells = 5 columns x 3 rows.
    const out = kitty.processText(apc(`a=T,f=100,i=9;${pngBase64(45, 50)}`));
    expect(out).toBe("\r\n".repeat(3));
    expect(elements).toHaveLength(1);
    expect(attached.has(elements[0])).toBe(true);
    expect(elements[0].src).toBe(`data:image/png;base64,${pngBase64(45, 50)}`);
    expect(elements[0].style).toMatchObject({
      display: "block",
      left: "30px",
      top: "100px",
      width: "50px",
      height: "60px",
    });
    expect(replies).toEqual([`${ESC}_Gi=9;OK${ESC}\\`]);
  });

  it("does not move the cursor when C=1", () => {
    const { kitty } = setup();
    expect(kitty.processText(apc(`a=T,f=100,C=1;${pngBase64(10, 20)}`))).toBe("");
  });

  it("clamps an unspecified-size placement to the remaining columns and the screen rows", () => {
    const { kitty, elements } = setup({ cursorX: 70 });
    const out = kitty.processText(apc(`a=T,f=100;${pngBase64(5000, 5000)}`));
    expect(elements[0].style).toMatchObject({ width: "100px", height: "480px" });
    expect(out).toBe("\r\n".repeat(24));
  });

  it("derives the missing dimension from the aspect ratio when only c or r is given", () => {
    const wide = setup();
    wide.kitty.processText(apc(`a=T,f=100,c=10;${pngBase64(200, 100)}`));
    // 10 cols = 100 px wide, 50 px tall = 3 rows of 20px.
    expect(wide.elements[0].style).toMatchObject({ width: "100px", height: "60px" });
    const tall = setup();
    tall.kitty.processText(apc(`a=T,f=100,r=4;${pngBase64(100, 200)}`));
    // 4 rows = 80 px tall, 40 px wide = 4 columns.
    expect(tall.elements[0].style).toMatchObject({ width: "40px", height: "80px" });
  });

  it("assembles a chunked upload (m=1 ... m=0) and places it once complete", () => {
    const { kitty, elements, replies } = setup();
    const full = pngBase64(30, 40);
    const third = Math.ceil(full.length / 3);
    const parts = [full.slice(0, third), full.slice(third, 2 * third), full.slice(2 * third)];
    expect(kitty.processText(apc(`a=T,f=100,i=4,m=1;${parts[0]}`))).toBe("");
    expect(kitty.processText(apc(`m=1;${parts[1]}`))).toBe("");
    expect(elements).toHaveLength(0);
    expect(replies).toEqual([]);
    const out = kitty.processText(apc(`m=0;${parts[2]}`));
    expect(out).toBe("\r\n".repeat(2));
    expect(elements).toHaveLength(1);
    expect(elements[0].src).toBe(`data:image/png;base64,${full}`);
    expect(replies).toEqual([`${ESC}_Gi=4;OK${ESC}\\`]);
  });

  it("assembles chunks that arrive split across processText calls at every byte", () => {
    const full = pngBase64(20, 20);
    const stream = `before${apc(`a=T,f=100,i=2,m=1;${full.slice(0, 20)}`)}${apc(`m=0;${full.slice(20)}`)}after`;
    for (let cut = 1; cut < stream.length; cut++) {
      const { kitty, elements, replies, plain } = setup();
      // Within one call, text flushed through onPlainText precedes the text it returns.
      const first = kitty.processText(stream.slice(0, cut));
      const flushedFirst = plain.join("");
      const second = kitty.processText(stream.slice(cut));
      const flushedSecond = plain.join("").slice(flushedFirst.length);
      const written = flushedFirst + first + flushedSecond + second;
      expect(written.replace(/\r\n/g, ""), `cut at ${cut}`).toBe("beforeafter");
      expect(elements, `cut at ${cut}`).toHaveLength(1);
      expect(elements[0].src).toBe(`data:image/png;base64,${full}`);
      expect(replies).toEqual([`${ESC}_Gi=2;OK${ESC}\\`]);
    }
  });

  it("holds a trailing ESC or ESC_ until the next chunk", () => {
    const { kitty } = setup();
    expect(kitty.processText("abc\x1b")).toBe("abc");
    expect(kitty.processText("[31mred")).toBe("\x1b[31mred");
    expect(kitty.processText("def\x1b_")).toBe("def");
    expect(kitty.processText("Ga=q,i=5;\x1b\\x")).toBe("x");
  });

  it("flushes preceding text through onPlainText before the graphic is processed", () => {
    const { kitty, plain } = setup();
    const out = kitty.processText(`hello${apc(`a=T,f=100,C=1;${pngBase64(10, 20)}`)}tail`);
    expect(plain).toEqual(["hello"]);
    expect(out).toBe("tail");
  });

  it("stores the image without placing it for a=t, then places it with a=p", () => {
    const { kitty, elements, replies } = setup();
    expect(kitty.processText(apc(`a=t,f=100,i=3;${pngBase64(10, 20)}`))).toBe("");
    expect(elements).toHaveLength(0);
    expect(kitty.processText(apc("a=p,i=3"))).toBe("\r\n");
    expect(elements).toHaveLength(1);
    expect(replies).toEqual([`${ESC}_Gi=3;OK${ESC}\\`, `${ESC}_Gi=3;OK${ESC}\\`]);
  });

  it("replies with an error when placing an unknown image", () => {
    const { kitty, replies } = setup();
    expect(kitty.processText(apc("a=p,i=99"))).toBe("");
    expect(replies).toEqual([`${ESC}_Gi=99;ENOENT:image not found${ESC}\\`]);
  });

  it("assigns ids to images sent without one, and avoids reusing explicit ids", () => {
    const { kitty, replies } = setup();
    kitty.processText(apc(`a=t,f=100,i=5;${pngBase64(10, 20)}`));
    kitty.processText(apc(`a=t,f=100;${pngBase64(10, 20)}`));
    expect(replies).toEqual([`${ESC}_Gi=5;OK${ESC}\\`, `${ESC}_Gi=6;OK${ESC}\\`]);
  });

  it("answers a capability query only when it has an id to reply to", () => {
    const { kitty, replies } = setup();
    kitty.processText(apc("a=q,i=31;"));
    kitty.processText(apc("a=q;"));
    expect(replies).toEqual([`${ESC}_Gi=31;OK${ESC}\\`]);
  });

  it("honours quiet levels for success and error replies", () => {
    const { kitty, replies } = setup();
    kitty.processText(apc(`a=t,f=100,i=1,q=1;${pngBase64(10, 20)}`));
    expect(replies).toEqual([]);
    kitty.processText(apc("a=p,i=77,q=1"));
    expect(replies).toEqual([`${ESC}_Gi=77;ENOENT:image not found${ESC}\\`]);
    kitty.processText(apc("a=p,i=78,q=2"));
    expect(replies).toHaveLength(1);
  });

  it("includes the placement id in replies", () => {
    const { kitty, replies } = setup();
    kitty.processText(apc(`a=t,f=100,i=1;${pngBase64(10, 20)}`));
    replies.length = 0;
    kitty.processText(apc("a=p,i=1,p=8"));
    expect(replies).toEqual([`${ESC}_Gi=1,p=8;OK${ESC}\\`]);
  });

  it("rejects non-direct transmission media", () => {
    const { kitty, replies, elements } = setup();
    expect(kitty.processText(apc("a=T,f=100,t=f,i=2;L3RtcC9hLnBuZw=="))).toBe("");
    expect(elements).toHaveLength(0);
    expect(replies).toEqual([`${ESC}_Gi=2;EINVAL:unsupported image format or medium${ESC}\\`]);
  });

  it("replies with an error even without an id when a transmission fails", () => {
    const { kitty, replies } = setup();
    kitty.processText(apc("a=t,f=100;"));
    expect(replies).toEqual([`${ESC}_G;EINVAL:unsupported image format or medium${ESC}\\`]);
  });

  it("decodes raw RGBA and RGB through the host and needs explicit dimensions", () => {
    const { kitty, decodeRaw, elements } = setup();
    const pixels = Buffer.alloc(2 * 2 * 4, 7).toString("base64");
    expect(kitty.processText(apc(`a=T,f=32,s=2,v=2,C=1;${pixels}`))).toBe("");
    expect(decodeRaw).toHaveBeenCalledWith(32, 2, 2, new Uint8Array(16).fill(7));
    expect(elements[0].src).toBe("data:image/png;base64,RAW");
    kitty.processText(apc(`a=T,f=24,s=1,v=1,C=1;${Buffer.from([1, 2, 3]).toString("base64")}`));
    expect(decodeRaw).toHaveBeenLastCalledWith(24, 1, 1, new Uint8Array([1, 2, 3]));
    const before = elements.length;
    kitty.processText(apc(`a=T,f=32,C=1;${pixels}`));
    expect(elements).toHaveLength(before);
  });

  it("fails raw uploads when the host cannot encode PNG", () => {
    const { kitty, replies } = setup({}, false);
    kitty.processText(apc(`a=T,f=32,s=1,v=1,i=1;${Buffer.alloc(4).toString("base64")}`));
    expect(replies[0]).toContain("EINVAL");
  });

  it("evicts the oldest stored image beyond 64", () => {
    const { kitty, replies } = setup();
    for (let id = 1; id <= 65; id++) kitty.processText(apc(`a=t,f=100,i=${id},q=1;${pngBase64(10, 20)}`));
    kitty.processText(apc("a=p,i=1"));
    kitty.processText(apc("a=p,i=65"));
    expect(replies).toEqual([
      `${ESC}_Gi=1;ENOENT:image not found${ESC}\\`,
      `${ESC}_Gi=65;OK${ESC}\\`,
    ]);
  });

  it("keeps at most 128 placements, dropping the oldest element", () => {
    const { kitty, elements, attached } = setup();
    for (let n = 0; n < 130; n++) kitty.processText(apc(`a=T,f=100,C=1,q=2;${pngBase64(10, 20)}`));
    expect(elements).toHaveLength(130);
    expect(attached.size).toBe(128);
    expect(attached.has(elements[0])).toBe(false);
    expect(attached.has(elements[129])).toBe(true);
  });
});

describe("createKittyGraphics deletion and rendering", () => {
  it("deletes placements by image id, and frees the image only for an uppercase mode", () => {
    const { kitty, attached, replies } = setup();
    kitty.processText(apc(`a=T,f=100,i=1,C=1;${pngBase64(10, 20)}`));
    kitty.processText(apc(`a=T,f=100,i=2,C=1;${pngBase64(10, 20)}`));
    kitty.processText(apc("a=d,d=i,i=1"));
    expect(attached.size).toBe(1);
    replies.length = 0;
    kitty.processText(apc("a=p,i=1,C=1"));
    expect(replies).toEqual([`${ESC}_Gi=1;OK${ESC}\\`]);
    kitty.processText(apc("a=d,d=I,i=1"));
    replies.length = 0;
    kitty.processText(apc("a=p,i=1"));
    expect(replies).toEqual([`${ESC}_Gi=1;ENOENT:image not found${ESC}\\`]);
  });

  it("deletes one placement of an image by placement id", () => {
    const { kitty, attached } = setup();
    kitty.processText(apc(`a=t,f=100,i=1;${pngBase64(10, 20)}`));
    kitty.processText(apc("a=p,i=1,p=10,C=1"));
    kitty.processText(apc("a=p,i=1,p=11,C=1"));
    kitty.processText(apc("a=d,d=i,i=1,p=10"));
    expect(attached.size).toBe(1);
  });

  it("deletes everything for d=a and clears stored images for d=A", () => {
    const { kitty, attached, replies } = setup();
    kitty.processText(apc(`a=T,f=100,i=1,C=1;${pngBase64(10, 20)}`));
    kitty.processText(apc("a=d"));
    expect(attached.size).toBe(0);
    kitty.processText(apc("a=d,d=A"));
    replies.length = 0;
    kitty.processText(apc("a=p,i=1"));
    expect(replies[0]).toContain("ENOENT");
  });

  it("deletes the placements under the cursor for d=c", () => {
    const { kitty, attached, geometry } = setup();
    kitty.processText(apc(`a=T,f=100,i=1,c=4,r=2,C=1;${pngBase64(10, 20)}`));
    geometry.cursorX = 20;
    kitty.processText(apc("a=d,d=c"));
    expect(attached.size).toBe(1);
    geometry.cursorX = 4;
    geometry.cursorY = 6;
    kitty.processText(apc("a=d,d=c"));
    expect(attached.size).toBe(0);
  });

  it("positions placements from the viewport and hides the ones scrolled out of view", () => {
    const { kitty, elements, geometry } = setup();
    kitty.processText(apc(`a=T,f=100,c=2,r=2,C=1;${pngBase64(10, 20)}`));
    expect(elements[0].style).toMatchObject({ display: "block", left: "30px", top: "100px" });
    geometry.viewportTopRow = 0;
    kitty.render();
    expect(elements[0].style.display).toBe("none");
    geometry.viewportTopRow = 107;
    kitty.render();
    expect(elements[0].style.display).toBe("none");
    geometry.viewportTopRow = 104;
    kitty.render();
    expect(elements[0].style).toMatchObject({ display: "block", top: "20px" });
  });

  it("places nothing while the cell size is unknown", () => {
    const { kitty, elements, replies } = setup({ cellWidth: 0 });
    expect(kitty.processText(apc(`a=T,f=100,i=1;${pngBase64(10, 20)}`))).toBe("");
    expect(elements).toHaveLength(0);
    expect(replies).toEqual([`${ESC}_Gi=1;OK${ESC}\\`]);
  });

  it("drops an interrupted chunked upload on clear", () => {
    const { kitty, elements } = setup();
    kitty.processText(apc(`a=T,f=100,i=1,m=1;${pngBase64(10, 20).slice(0, 8)}`));
    kitty.clear();
    expect(kitty.processText(apc("m=0;"))).toBe("");
    expect(elements).toHaveLength(0);
  });

  it("removes its elements and passes text through after dispose", () => {
    const { kitty, attached } = setup();
    kitty.processText(apc(`a=T,f=100,C=1;${pngBase64(10, 20)}`));
    kitty.dispose();
    expect(attached.size).toBe(0);
    const graphic = apc("a=q,i=1;");
    expect(kitty.processText(graphic)).toBe(graphic);
  });
});
