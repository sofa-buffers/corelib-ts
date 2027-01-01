/** The short-string routes of `decodeUtf8` and `writeString` against the platform codec. */
import { describe, expect, it } from "vitest";
import { OStream, SofabError, decodeUtf8 } from "../src/index.js";

const fatal = new TextDecoder("utf-8", { fatal: true });
function platform(b: Uint8Array): string | null {
  try {
    return fatal.decode(b);
  } catch {
    return null;
  }
}
function ours(b: Uint8Array): string | null {
  // Off a non-zero start, with a continuation byte behind the range.
  const buf = new Uint8Array(b.length + 4).fill(0x80);
  buf.set(b, 2);
  try {
    return decodeUtf8(buf, 2, 2 + b.length);
  } catch (e) {
    if (e instanceof SofabError) return null;
    throw e;
  }
}
function same(b: Uint8Array): void {
  const got = ours(b);
  const want = platform(b);
  if (got !== want) expect({ bytes: [...b], got }).toEqual({ bytes: [...b], got: want });
}

describe("decodeUtf8 on short payloads agrees with the platform decoder", () => {
  it("for every two-byte payload", () => {
    for (let a = 0; a < 256; a++) for (let b = 0; b < 256; b++) same(Uint8Array.of(a, b));
  });
  it("for every three-byte lead at the edges of its continuation ranges", () => {
    const edge = [0x00, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbb, 0xbf, 0xc0, 0xff];
    for (let a = 0xe0; a < 0x100; a++)
      for (const b of edge)
        for (const c of edge) {
          same(Uint8Array.of(a, b, c));
          same(Uint8Array.of(0x78, a, b, c, 0x79));
          for (const d of edge) same(Uint8Array.of(a, b, c, d));
        }
  });
  it("for text around the length limit, whole and truncated", () => {
    const enc = new TextEncoder();
    for (const unit of ["ä", "€", "aß", "x€", "😀", "\ufeff"])
      for (let n = 1; n <= 20; n++) {
        const b = enc.encode(unit.repeat(n));
        same(b);
        same(b.subarray(0, b.length - 1));
      }
  });
});

describe("writeString writes the same field on every route", () => {
  const texts = ["", "a", "x".repeat(15), "x".repeat(16), "x".repeat(255), "x".repeat(256), "ä", "xä", "x\u007f", "x\u0080"];
  for (const id of [0, 15, 16, 2047, 2048])
    it(`id ${id}`, () => {
      for (const text of texts) {
        // One byte of buffer under a sink never has the room the short route asks for.
        const out: number[] = [];
        const slow = new OStream(new Uint8Array(1), 0, (b, s, e) => {
          for (let i = s; i < e; i++) out.push(b[i]!);
        });
        slow.writeString(id, text);
        slow.flush();
        const roomy = new OStream(new Uint8Array(1024));
        roomy.writeString(id, text);
        expect([...roomy.bytes()]).toEqual(out);
        const exact = new OStream(new Uint8Array(out.length));
        exact.writeString(id, text);
        expect([...exact.bytes()]).toEqual(out);
      }
    });
  it("commits a held-back sequence header first", () => {
    const os = new OStream(new Uint8Array(16));
    os.writeSequenceBeginLazy(1);
    os.writeString(0, "ab");
    os.writeSequenceEnd();
    expect([...os.bytes()]).toEqual([0x0e, 0x02, 0x12, 0x61, 0x62, 0x07]);
  });
  it("leaves the buffer untouched when it refuses an unpaired surrogate", () => {
    const buf = new Uint8Array(32);
    const os = new OStream(buf);
    expect(() => os.writeString(1, "abc\ud800")).toThrow(SofabError);
    expect(buf.every((b) => b === 0)).toBe(true);
  });
});
