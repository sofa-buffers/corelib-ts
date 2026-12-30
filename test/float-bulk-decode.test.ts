/**
 * The two routes of the decoder's float-array fill, the block copy and the element loop,
 * give the same values for every length around their thresholds, for every chunk size and
 * for every kind of element, and they touch nothing outside the array.
 */

import { describe, expect, it } from "vitest";
import { FP32_READ_COPY_MIN, FP64_READ_COPY_MIN } from "../src/constants.js";
import { BulkMode, DecodeStatus, IStream, decode, type ArrayTarget } from "../src/index.js";
import { arrayWire, type FloatBits } from "./helpers/float-wire.js";

const SPECIAL32 = [
  0x7f800001, 0xffc00000, 0x7f800000, 0xff800000, 0x80000000, 0x00000000, 0x00000001, 0x7f7fffff,
  0x7fffffff, 0x3f8ccccd, 0xc0490fdb,
];
const SPECIAL64 = [
  0x7ff0000000000001n, 0xfff8000000000000n, 0x7ff0000000000000n, 0xfff0000000000000n,
  0x8000000000000000n, 0n, 1n, 0x7fefffffffffffffn, 0x7fffffffffffffffn, 0x3ff199999999999an,
  0xc00921fb54442d18n,
];
const GUARD = 0xa5;

/** Lengths on both sides of `min`, and of the fp64 loop's batch of 8. */
const lengths = (min: number): number[] => [
  1, 2, 7, 8, 9, 15, 16, 17, min - 1, min, min + 1, 2 * min + 1, 200,
];

interface Width {
  name: string;
  size: number;
  min: number;
  bits: (n: number) => FloatBits[];
  target: (memory: ArrayBuffer, n: number) => ArrayTarget;
}

const WIDTHS: Width[] = [
  {
    name: "fp32 into f32",
    size: 4,
    min: FP32_READ_COPY_MIN,
    bits: (n) => Array.from({ length: n }, (_, i) => SPECIAL32[(i * 7 + n) % SPECIAL32.length]!),
    target: (memory, n) => ({ mode: BulkMode.F32, f32: new Float32Array(memory, 8, n) }),
  },
  {
    name: "fp64 into f64",
    size: 8,
    min: FP64_READ_COPY_MIN,
    bits: (n) => Array.from({ length: n }, (_, i) => SPECIAL64[(i * 7 + n) % SPECIAL64.length]!),
    target: (memory, n) => ({ mode: BulkMode.F64, f64: new Float64Array(memory, 8, n) }),
  },
];

/** What the destination's memory holds after decoding `bits`, guard bytes included. */
function expected(bits: FloatBits[], size: number): Uint8Array {
  const memory = new Uint8Array(16 + bits.length * size).fill(GUARD);
  const body = memory.buffer.slice(8, 8 + bits.length * size);
  if (size === 4) new Uint32Array(body).set(bits as number[]);
  else new BigUint64Array(body).set(bits as bigint[]);
  memory.set(new Uint8Array(body), 8);
  return memory;
}

/**
 * `memory` with every NaN element replaced by the canonical one: which NaN a decoded one
 * is has no meaning (§4.6) and is the engine's choice where it goes through a `number`.
 */
function nansAlike(memory: Uint8Array, size: number): Uint8Array {
  const body = memory.buffer.slice(8, memory.length - 8) as ArrayBuffer;
  if (size === 4) {
    const w = new Uint32Array(body);
    w.forEach((x, i) => void ((x & 0x7fffffff) > 0x7f800000 && (w[i] = 0x7fc00000)));
  } else {
    const w = new BigUint64Array(body);
    w.forEach((x, i) => void ((x & (2n ** 63n - 1n)) > 0x7ffn << 52n && (w[i] = 0x7ff8n << 48n)));
  }
  const out = memory.slice();
  out.set(new Uint8Array(body), 8);
  return out;
}

describe("a float array is filled with its values, by either route", () => {
  for (const w of WIDTHS) {
    it(`${w.name}, in one feed`, () => {
      for (const n of lengths(w.min)) {
        const bits = w.bits(n);
        const wire = arrayWire(1, bits);
        // At every alignment of the payload in its own memory.
        for (let shift = 0; shift < 8; shift++) {
          const chunk = new Uint8Array(wire.length + 16).fill(0xff);
          chunk.set(wire, shift);
          const memory = new Uint8Array(16 + n * w.size).fill(GUARD);
          decode(chunk.subarray(shift, shift + wire.length), {
            arrayBulk: () => w.target(memory.buffer, n),
          });
          expect(nansAlike(memory, w.size), `${n} at ${shift}`).toEqual(
            nansAlike(expected(bits, w.size), w.size),
          );
        }
      }
    });

    it(`${w.name}, in chunks of every size`, () => {
      const sizes = [1, 2, 3, 5, 7, 8, 9, 13, 64, w.min * w.size - 1, w.min * w.size, w.min * w.size + 3];
      for (const n of lengths(w.min)) {
        const bits = w.bits(n);
        const wire = arrayWire(1, bits);
        for (const size of sizes) {
          const memory = new Uint8Array(16 + n * w.size).fill(GUARD);
          const target = w.target(memory.buffer, n);
          let ended = 0;
          const is = new IStream({ arrayBulk: () => target, arrayEnd: () => void ended++ });
          let status: DecodeStatus = DecodeStatus.Complete;
          for (let i = 0; i < wire.length; i += size) {
            // A chunk is only borrowed: spoil it as soon as the feed returns.
            const chunk = wire.slice(i, i + size);
            status = is.feed(chunk);
            chunk.fill(0xee);
          }
          expect(status).toBe(DecodeStatus.Complete);
          expect(ended).toBe(1);
          expect(nansAlike(memory, w.size), `${n} by ${size}`).toEqual(
            nansAlike(expected(bits, w.size), w.size),
          );
        }
      }
    });

    it(`${w.name}, cut short: the elements that arrived, then zeros`, () => {
      const n = 2 * w.min;
      const bits = w.bits(n);
      const wire = arrayWire(1, bits);
      const head = wire.length - n * w.size;
      for (const kept of [0, 1, w.min - 1, w.min, n - 1]) {
        for (const extra of [0, 1, w.size - 1]) {
          const memory = new Uint8Array(16 + n * w.size).fill(GUARD);
          expect(() =>
            decode(wire.subarray(0, head + kept * w.size + extra), {
              arrayBulk: () => w.target(memory.buffer, n),
            }),
          ).toThrow(/truncated/);
          const zero: FloatBits = w.size === 4 ? 0 : 0n;
          const want = bits.map((b, i) => (i < kept ? b : zero));
          expect(nansAlike(memory, w.size), `${kept} + ${extra}`).toEqual(
            nansAlike(expected(want, w.size), w.size),
          );
        }
      }
    });
  }

  it("refuses a destination that is one element short, before it writes", () => {
    for (const w of WIDTHS) {
      const n = w.min + 1;
      const memory = new Uint8Array(16 + n * w.size).fill(GUARD);
      expect(() =>
        decode(arrayWire(1, w.bits(n)), { arrayBulk: () => w.target(memory.buffer, n - 1) }),
      ).toThrow(/destination holds/);
      expect(memory.every((b) => b === GUARD)).toBe(true);
    }
  });
});

describe("a float field whose words are read in the fast lane", () => {
  it("rejects a wrong word like the resumable path does", () => {
    const code = (feed: (is: IStream) => void): string => {
      try {
        feed(new IStream({}));
      } catch (e) {
        return (e as { code: string }).code;
      }
      return "none";
    };
    // Scalar and array words: a wrong width for the subtype, string/blob elements,
    // reserved subtypes, and a length whose word takes two bytes.
    for (const head of [[0x0a], [0x0d, 0x02], [0x0d, 0x00]]) {
      for (const word of [[0x21], [0x40], [0x04], [0x27], [0x00], [0x48], [0xa0, 0x01]]) {
        const wire = Uint8Array.of(...head, ...word, ...new Array<number>(24).fill(0));
        const whole = code((is) => void is.feed(wire));
        const bytes = code((is) => {
          for (const b of wire) is.feed(Uint8Array.of(b));
        });
        expect(whole, `${head} ${word}`).toBe("INVALID_MSG");
        expect(bytes, `${head} ${word}`).toBe("INVALID_MSG");
      }
    }
  });
});
