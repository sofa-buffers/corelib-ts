/**
 * §4.6: the received bits of an `fp32` reach the visitor unchanged, a signaling `NaN`
 * included, and a re-encode keeps the bits of every value but a `NaN`, which goes out
 * in its canonical encoding.
 *
 * The bits channel exists because of one value kind: an fp32 **signaling** NaN
 * (`0x7F800001`). A JS `number` is a 64-bit double, and widening an fp32 sNaN into a
 * double quiets it (sets the is-quiet bit 22 → `0x7FC00001`), so only
 * {@link Visitor.fp32}'s `bits` shows what was received. Those bits no longer matter to
 * a re-encode: `test/canonical-nan.test.ts` holds the encoder's half of the rule.
 */

import { describe, expect, it } from "vitest";
import { IStream, decode, fp32RawBytes, type Visitor, growingOStream } from "../src/index.js";
import { arrayWire, payloadOf, scalarWire } from "./helpers/float-wire.js";
import { bytesToHex } from "./helpers/hex.js";
import { TranscodeVisitor } from "./helpers/recording-visitor.js";

// fp32 bit patterns, little-endian on the wire.
const FP32_SNAN = Uint8Array.of(0x01, 0x00, 0x80, 0x7f); // 0x7F800001 (signaling)
const FP32_QNAN = Uint8Array.of(0x01, 0x00, 0xc0, 0x7f); // 0x7FC00001 (quiet)
const FP32_NEG_QNAN = Uint8Array.of(0x00, 0x00, 0xc0, 0xff); // 0xFFC00000
const FP32_NORMAL = Uint8Array.of(0xd0, 0x0f, 0x49, 0x40); // ~3.14159
// The same four as words, and the one encoding of a NaN.
const SNAN = 0x7f800001;
const NANS = [SNAN, 0x7fc00001, 0xffc00000];
const NORMAL = 0x40490fd0;
const CANONICAL = 0x7fc00000;
// fp64 signaling NaN, and the one encoding of a NaN.
const SNAN64 = 0x7ff0000000000001n;
const CANONICAL64 = 0x7ff8000000000000n;

/** Decode `bytes` in one shot (contiguous fast path) into `visitor`. */
function decodeWhole(bytes: Uint8Array, visitor: Visitor): void {
  decode(bytes, visitor);
}

/** Decode `bytes` one byte at a time (resumable streaming state machine). */
function decodeChunked(bytes: Uint8Array, visitor: Visitor): void {
  const is = new IStream(visitor);
  for (let i = 0; i < bytes.length; i++) is.feed(bytes.subarray(i, i + 1));
}

const DRIVERS: [string, (b: Uint8Array, v: Visitor) => void][] = [
  ["contiguous decode", decodeWhole],
  ["streaming decode", decodeChunked],
];

/** Re-encode `wire` through the transcode visitor and return the bytes. */
function roundtrip(wire: Uint8Array, drive: (b: Uint8Array, v: Visitor) => void): Uint8Array {
  const out = growingOStream();
  drive(wire, new TranscodeVisitor(out));
  return out.bytes();
}

describe("float payloads round-trip bit-for-bit, a NaN canonically (§4.6)", () => {
  for (const [name, drive] of DRIVERS) {
    describe(name, () => {
      it("re-encodes a scalar NaN of any kind as the canonical one", () => {
        for (const bits of NANS) {
          expect(bytesToHex(roundtrip(scalarWire(7, bits), drive))).toBe(
            bytesToHex(scalarWire(7, CANONICAL)),
          );
        }
      });

      it("preserves a normal scalar", () => {
        const wire = scalarWire(3, NORMAL);
        expect(bytesToHex(roundtrip(wire, drive))).toBe(bytesToHex(wire));
      });

      it("re-encodes a signaling NaN element, and only that one, as the canonical one", () => {
        expect(bytesToHex(roundtrip(arrayWire(5, [SNAN, NORMAL]), drive))).toBe(
          bytesToHex(arrayWire(5, [CANONICAL, NORMAL])),
        );
      });

      it("re-encodes an fp64 signaling NaN as the canonical one", () => {
        expect(bytesToHex(roundtrip(scalarWire(2, SNAN64), drive))).toBe(
          bytesToHex(scalarWire(2, CANONICAL64)),
        );
      });
    });
  }
});

describe("the fp32 bits channel delivers what was received (#66)", () => {
  /** Decode one fp32 field and return its `bits`. */
  function bitsOf(wire: Uint8Array, drive: (b: Uint8Array, v: Visitor) => void): number {
    let bits = 0;
    drive(wire, { fp32: (_id, _v, b) => void (bits = b >>> 0) });
    return bits;
  }

  for (const [name, drive] of DRIVERS) {
    it(`a scalar, every NaN included (${name})`, () => {
      for (const bits of [...NANS, NORMAL]) {
        expect(bitsOf(scalarWire(7, bits), drive)).toBe(bits);

        const out = growingOStream();
        out.writeFp32Bits(7, bits);
        expect(bytesToHex(out.bytes())).toBe(
          bytesToHex(scalarWire(7, bits === NORMAL ? NORMAL : CANONICAL)),
        );
      }
    });

    it(`an array element, every NaN included (${name})`, () => {
      let seen = new Uint32Array(0);
      drive(arrayWire(5, [...NANS, NORMAL]), {
        arrayBulk: (_id, _kind, count) => {
          seen = new Uint32Array(count);
          return { bits: seen };
        },
      });
      expect([...seen]).toStrictEqual([...NANS, NORMAL]);

      const out = growingOStream();
      out.writeFp32ArrayRaw(5, Uint8Array.from(payloadOf(...seen)));
      expect(bytesToHex(out.bytes())).toBe(
        bytesToHex(arrayWire(5, [CANONICAL, CANONICAL, CANONICAL, NORMAL])),
      );
    });
  }

  it("the value beside the bits is a NaN too", () => {
    let seenValue = 0;
    let seenBits = 0;
    decode(scalarWire(1, SNAN), {
      fp32(_id, value, bits) {
        seenValue = value;
        seenBits = bits;
      },
    });
    // `bits` is always present: a number needs no opt-in flag and no view (§6.7).
    expect(seenBits >>> 0).toBe(SNAN);
    // Which NaN the value is belongs to the engine: a double cannot be relied on to
    // hold the received bits, which is why the bits come beside it.
    expect(seenValue).toBeNaN();
  });
});

describe("the fp32 bits survive encoder use during the callback", () => {
  // The hazard a shared scratch buffer used to carry: a consumer that writes an
  // unrelated fp32 inside the callback, before it uses the bits it was handed, must
  // still have them intact. A number cannot be clobbered by anything — which is the
  // argument for passing one (§6.6/§6.7) — and this pins that end-to-end.
  for (const [name, drive] of DRIVERS) {
    it(`keeps the bits intact across an interleaved writeFp32 (${name})`, () => {
      for (const received of [SNAN, NORMAL]) {
        const out = growingOStream();
        let seen = 0;
        drive(scalarWire(1, received), {
          fp32(id, _value, bits) {
            // Pack an unrelated float first — this is what would clobber a shared
            // scratch — then re-emit the bits we were handed.
            out.writeFp32(9, 1.5);
            out.writeFp32Bits(id, bits);
            seen = bits >>> 0;
          },
        });

        expect(seen).toBe(received);
        expect(bytesToHex(out.bytes())).toBe(
          bytesToHex(scalarWire(9, 0x3fc00000)) +
            bytesToHex(scalarWire(1, received === SNAN ? CANONICAL : received)),
        );
      }
    });
  }
});

describe("fp32RawBytes — the generated layer's raw companion", () => {
  // A generated message stores an `fp32` in a JS `number`, which cannot hold a
  // signaling NaN's payload, so it may keep the four received wire bytes beside the
  // value. The function returns them unchanged; writing them is what makes a NaN
  // canonical. What the visitor
  // hands over is the 32-bit WORD — a number costs nothing to pass, where the
  // byte view it replaced was an allocation per value and a borrowed slice §6.7
  // forbids — so turning that word back into bytes is this function.

  it("writes the word little-endian, byte k in bits 8*k", () => {
    expect([...fp32RawBytes(0x7f800001)]).toStrictEqual([...FP32_SNAN]);
    expect([...fp32RawBytes(0x40490fd0)]).toStrictEqual([0xd0, 0x0f, 0x49, 0x40]);
  });

  it("keeps the sign bit — the word arrives as a signed 32-bit number", () => {
    // `Visitor.fp32`'s `bits` is an int32, so 0xFFC00000 arrives as a negative
    // number. `>>> 8` on a negative operand is the unsigned shift for exactly
    // this reason; a signed `>>` would smear the sign into bytes 1..3.
    expect([...fp32RawBytes(0xffc00000 | 0)]).toStrictEqual([...FP32_NEG_QNAN]);
    expect([...fp32RawBytes(-1)]).toStrictEqual([0xff, 0xff, 0xff, 0xff]);
  });

  it("gives each call its own 4 bytes — no shared scratch", () => {
    // A shared buffer would make two companions in one message alias each other,
    // and §6.7 forbids handing out a view into anything the library reuses.
    const a = fp32RawBytes(0x7f800001);
    const b = fp32RawBytes(0x40490fd0);
    expect(a).not.toBe(b);
    expect(a).toHaveLength(4);
    expect([...a]).toStrictEqual([...FP32_SNAN]);
    expect([...b]).toStrictEqual([0xd0, 0x0f, 0x49, 0x40]);
  });

  it("round-trips every fp32 bit pattern this file names", () => {
    for (const wire of [FP32_SNAN, FP32_QNAN, FP32_NEG_QNAN, FP32_NORMAL]) {
      const bits = new DataView(wire.buffer, wire.byteOffset, 4).getInt32(0, true);
      expect([...fp32RawBytes(bits)]).toStrictEqual([...wire]);
    }
  });
});
