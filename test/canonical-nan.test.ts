/**
 * `NaN` has one encoding (CORELIB_PLAN §4.6, §6.5): whatever its sign, kind or
 * payload, an encoder writes `0x7FC00000` (fp32) or `0x7FF8000000000000` (fp64), at a
 * scalar and at every array element. A decoder accepts every pattern and delivers a
 * `NaN`. Every other float keeps its exact bits.
 *
 * The shared vectors carry no `NaN`, so this file is the whole proof. A JS `number`
 * cannot be trusted to hold the bits of a chosen `NaN` — the engine may change them on
 * any load or store — so the patterns enter as integer words: through the raw writers,
 * through a typed array's own storage, and through hand-built wire bytes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArrayKind,
  FixlenSubtype,
  IStream,
  OStream,
  decode,
  fp32RawBytes,
  growingOStream,
  jsKernel,
  setKernel,
  type FlushSink,
  type Visitor,
} from "../src/index.js";
import { FLOAT_VIEW_COST, FP32_HANDLE_MIN, FP64_HANDLE_MIN } from "../src/constants.js";
import { arrayWire, floatsOf, payloadOf, scalarWire, type FloatBits } from "./helpers/float-wire.js";
import { bytesToHex } from "./helpers/hex.js";
import { TranscodeVisitor } from "./helpers/recording-visitor.js";

const CANONICAL32 = 0x7fc00000;
const CANONICAL64 = 0x7ff8000000000000n;

const NAN32: [string, number][] = [
  ["the canonical one", CANONICAL32],
  ["quiet with a payload", 0x7fc00001],
  ["quiet with every bit set", 0x7fffffff],
  ["negative quiet", 0xffc00000],
  ["negative with every bit set", 0xffffffff],
  ["signaling, lowest payload bit", 0x7f800001],
  ["signaling, highest payload bit", 0x7fa00000],
  ["negative signaling", 0xff800001],
];

const NAN64: [string, bigint][] = [
  ["the canonical one", CANONICAL64],
  ["quiet with a payload", 0x7ff8000000000001n],
  ["quiet with every bit set", 0x7fffffffffffffffn],
  ["negative quiet", 0xfff8000000000000n],
  ["negative with every bit set", 0xffffffffffffffffn],
  ["signaling, payload in the low word only", 0x7ff0000000000001n],
  ["signaling, top bit of the low word only", 0x7ff0000080000000n],
  ["signaling, payload in the high word only", 0x7ff0000100000000n],
  ["negative signaling, low word only", 0xfff0000000000001n],
  ["negative signaling, high word only", 0xfff4000000000000n],
];

/** Everything next to a `NaN` in the bit patterns, and what §6.5 names. */
const EXACT32 = [
  0x00000000, 0x80000000, 0x7f800000, 0xff800000, 0x00000001, 0x80000001, 0x7f7fffff, 0xff7fffff,
  0x007fffff, 0x3fc00000,
];
const EXACT64 = [
  0x0000000000000000n, 0x8000000000000000n, 0x7ff0000000000000n, 0xfff0000000000000n,
  0x0000000000000001n, 0x8000000000000001n, 0x7fefffffffffffffn, 0xffefffffffffffffn,
  0x00000000ffffffffn, 0x3ff80000ffffffffn,
];

/** What the encoder must write for `bits`. */
function canonical(bits: FloatBits): FloatBits {
  if (typeof bits === "number") return NAN32.some(([, n]) => n === bits) ? CANONICAL32 : bits;
  return NAN64.some(([, n]) => n === bits) ? CANONICAL64 : bits;
}

/**
 * An encoder that has already written enough short float arrays to hold its `DataView`
 * over `memory`, so the next short array goes out through that.
 */
function warmStream(memory: Uint8Array): OStream {
  const os = new OStream(memory);
  for (let i = 0; i < FLOAT_VIEW_COST; i++) {
    os.reset();
    os.writeFp32Array(1, [1, 2]);
  }
  os.reset();
  return os;
}

/** The output buffers of the matrix: one block, and streams down to one byte. */
const BUFFERS: [string, (write: (os: OStream) => void) => string][] = [
  ["one buffer", (write) => {
    const os = new OStream(new Uint8Array(1 << 14));
    write(os);
    return bytesToHex(os.bytes());
  }],
  ["a reused buffer", (write) => {
    const os = warmStream(new Uint8Array(1 << 14));
    write(os);
    return bytesToHex(os.bytes());
  }],
  ["a growing buffer", (write) => {
    const os = growingOStream();
    write(os);
    return bytesToHex(os.bytes());
  }],
  ...[1, 2, 3, 4, 5, 7, 8, 9, 64].map((size): [string, (write: (os: OStream) => void) => string] => [
    `a ${size}-byte buffer`,
    (write) => {
      let hex = "";
      const sink: FlushSink = (buf, start, end) => void (hex += bytesToHex(buf.slice(start, end)));
      const os = new OStream(new Uint8Array(size), 0, sink);
      write(os);
      os.flush();
      return hex;
    },
  ]),
];

/** Every entry point that puts one fp32 on the wire. */
const SCALAR32: [string, (os: OStream, id: number, bits: number) => void][] = [
  ["writeFp32", (os, id, b) => os.writeFp32(id, floatsOf([b])[0]!)],
  ["writeFp32Bits", (os, id, b) => os.writeFp32Bits(id, b)],
  ["writeFp32Bits, signed word", (os, id, b) => os.writeFp32Bits(id, b | 0)],
  ["writeFixlen", (os, id, b) => os.writeFixlen(id, Uint8Array.from(payloadOf(b)), FixlenSubtype.Fp32)],
  ["writeFixlen of fp32RawBytes", (os, id, b) => os.writeFixlen(id, fp32RawBytes(b), FixlenSubtype.Fp32)],
];
const SCALAR64: [string, (os: OStream, id: number, bits: bigint) => void][] = [
  ["writeFp64", (os, id, b) => os.writeFp64(id, floatsOf([b])[0]!)],
  ["writeFixlen", (os, id, b) => os.writeFixlen(id, Uint8Array.from(payloadOf(b)), FixlenSubtype.Fp64)],
];

/** Every entry point that puts an fp32 / fp64 array on the wire, per kind of source. */
const ARRAY32: [string, (os: OStream, id: number, bits: number[]) => void][] = [
  ["writeFp32Array of a Float32Array", (os, id, b) => os.writeFp32Array(id, floatsOf(b))],
  ["writeFp32Array of a Float32Array view", (os, id, b) =>
    os.writeFp32Array(id, floatsOf([1, ...b, 1]).subarray(1, b.length + 1))],
  ["writeFp32Array of a number[]", (os, id, b) => os.writeFp32Array(id, [...floatsOf(b)])],
  ["writeFp32Array of a Float64Array", (os, id, b) => os.writeFp32Array(id, new Float64Array(floatsOf(b)))],
  ["writeFp32ArrayRaw", (os, id, b) => os.writeFp32ArrayRaw(id, Uint8Array.from(payloadOf(...b)))],
  ["writeFp32ArrayRaw, unaligned", (os, id, b) =>
    os.writeFp32ArrayRaw(id, Uint8Array.from([0xff, ...payloadOf(...b)]).subarray(1))],
];
const ARRAY64: [string, (os: OStream, id: number, bits: bigint[]) => void][] = [
  ["writeFp64Array of a Float64Array", (os, id, b) => os.writeFp64Array(id, floatsOf(b))],
  ["writeFp64Array of a Float64Array view", (os, id, b) =>
    os.writeFp64Array(id, floatsOf([1n, ...b, 1n]).subarray(1, b.length + 1))],
  ["writeFp64Array of a number[]", (os, id, b) => os.writeFp64Array(id, [...floatsOf(b)])],
];

/** Both sides of the bulk thresholds and of the eight-element scan step. */
const LENGTHS = [1, 2, 5, 8, 15, 16, 17, 23, 39, 40, 41, 63, 64, 65, 71, 200];

describe("a scalar NaN is written in its canonical encoding (§4.6)", () => {
  for (const [buffer, encode] of BUFFERS) {
    for (const [name, write] of SCALAR32) {
      it(`${name} through ${buffer}`, () => {
        for (const [what, bits] of NAN32) {
          expect(encode((os) => write(os, 3, bits)), what).toBe(bytesToHex(scalarWire(3, CANONICAL32)));
        }
        for (const bits of EXACT32) {
          expect(encode((os) => write(os, 3, bits))).toBe(bytesToHex(scalarWire(3, bits)));
        }
      });
    }
    for (const [name, write] of SCALAR64) {
      it(`${name} (fp64) through ${buffer}`, () => {
        for (const [what, bits] of NAN64) {
          expect(encode((os) => write(os, 3, bits)), what).toBe(bytesToHex(scalarWire(3, CANONICAL64)));
        }
        for (const bits of EXACT64) {
          expect(encode((os) => write(os, 3, bits))).toBe(bytesToHex(scalarWire(3, bits)));
        }
      });
    }
  }
});

describe("a NaN array element is canonical, its neighbours keep their bits (§4.8)", () => {
  // Every NaN pattern with every exact value around it, in one array.
  const mixed32 = NAN32.flatMap(([, b], i) => [EXACT32[i % EXACT32.length]!, b]).concat(EXACT32);
  const mixed64 = NAN64.flatMap(([, b], i) => [EXACT64[i % EXACT64.length]!, b]).concat(EXACT64);

  for (const [buffer, encode] of BUFFERS) {
    for (const [name, write] of ARRAY32) {
      it(`${name} through ${buffer}`, () => {
        expect(encode((os) => write(os, 1, mixed32))).toBe(
          bytesToHex(arrayWire(1, mixed32.map(canonical))),
        );
        expect(encode((os) => write(os, 1, EXACT32))).toBe(bytesToHex(arrayWire(1, EXACT32)));
      });
    }
    for (const [name, write] of ARRAY64) {
      it(`${name} through ${buffer}`, () => {
        expect(encode((os) => write(os, 1, mixed64))).toBe(
          bytesToHex(arrayWire(1, mixed64.map(canonical))),
        );
        expect(encode((os) => write(os, 1, EXACT64))).toBe(bytesToHex(arrayWire(1, EXACT64)));
      });
    }
  }

  it("finds the one NaN at any position of a run of any length", () => {
    const encode = BUFFERS[0]![1];
    for (const n of LENGTHS) {
      const base32 = Array.from({ length: n }, (_, i) => EXACT32[i % EXACT32.length]!);
      const base64 = Array.from({ length: n }, (_, i) => EXACT64[i % EXACT64.length]!);
      for (const [name, write] of ARRAY32) {
        expect(encode((os) => write(os, 1, base32)), `${name}, ${n}`).toBe(
          bytesToHex(arrayWire(1, base32)),
        );
      }
      for (const [name, write] of ARRAY64) {
        expect(encode((os) => write(os, 1, base64)), `${name}, ${n}`).toBe(
          bytesToHex(arrayWire(1, base64)),
        );
      }
      // A finite background, so the NaN alone is what gives the run away.
      for (let at = 0; at < n; at++) {
        const w32: number[] = new Array<number>(n).fill(0x3fc00000);
        w32[at] = 0xff800001;
        const want32 = bytesToHex(arrayWire(1, w32.map(canonical)));
        for (const [name, write] of ARRAY32) {
          expect(encode((os) => write(os, 1, w32)), `${name}, ${at} of ${n}`).toBe(want32);
        }
        const w64: bigint[] = new Array<bigint>(n).fill(0x3ff8000000000000n);
        w64[at] = 0xfff0000000000001n;
        const want64 = bytesToHex(arrayWire(1, w64.map(canonical)));
        for (const [name, write] of ARRAY64) {
          expect(encode((os) => write(os, 1, w64)), `${name}, ${at} of ${n}`).toBe(want64);
        }
      }
    }
  });

  it("keeps the bits of a run whose sum is a NaN although no element is one", () => {
    // The kernel finds a NaN by adding a run up, and opposite infinities or an fp64
    // overflow in both directions give a NaN too. That must cost time, never bits.
    const encode = BUFFERS[0]![1];
    for (const n of LENGTHS) {
      const inf32 = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 0x7f800000 : 0xff800000));
      const max64 = Array.from({ length: n }, (_, i) =>
        i % 4 < 2 ? 0x7fefffffffffffffn : 0xffefffffffffffffn);
      for (const [, write] of ARRAY32) {
        expect(encode((os) => write(os, 1, inf32))).toBe(bytesToHex(arrayWire(1, inf32)));
      }
      for (const [, write] of ARRAY64) {
        expect(encode((os) => write(os, 1, max64))).toBe(bytesToHex(arrayWire(1, max64)));
      }
    }
  });
});

describe("a source inside the output buffer's own memory (§4.8)", () => {
  // The run is written over its own source here, so an encoder that went back to the
  // source for a second look would find shifted bytes there.
  const START = 8;
  const BIG_ENDIAN_HOST = new Uint8Array(Uint16Array.of(1).buffer)[0] === 0;
  // `width` is the element size of a typed-array source, whose bytes are in host order,
  // and 1 for a raw payload, which is in wire order everywhere.
  function encodeInPlace(
    bits: readonly FloatBits[],
    write: (os: OStream, source: Uint8Array) => void,
    width: 1 | 4 | 8,
    warm: boolean,
  ): string {
    const memory = new Uint8Array(1 << 12);
    const os = warm ? warmStream(memory) : new OStream(memory);
    const payload = Uint8Array.from(payloadOf(...bits));
    if (BIG_ENDIAN_HOST) {
      for (let i = 0; i < payload.length; i += width) payload.subarray(i, i + width).reverse();
    }
    memory.set(payload, START);
    write(os, memory.subarray(START, START + payload.length));
    return bytesToHex(os.bytes());
  }
  const IN_PLACE32: [string, (os: OStream, s: Uint8Array) => void, 1 | 4][] = [
    ["writeFp32Array", (os, s) => os.writeFp32Array(1, new Float32Array(s.buffer, s.byteOffset, s.length / 4)), 4],
    ["writeFp32ArrayRaw", (os, s) => os.writeFp32ArrayRaw(1, s), 1],
  ];

  for (const warm of [false, true]) for (const [name, write, width] of IN_PLACE32) {
    it(`${name}${warm ? ", reused encoder," : ""} finds the NaN and touches nothing else`, () => {
      for (const n of LENGTHS) {
        for (let at = 0; at < n; at++) {
          const w: number[] = new Array<number>(n).fill(0x3fc00000);
          w[at] = 0xff800001;
          expect(encodeInPlace(w, write, width, warm), `${at} of ${n}`).toBe(
            bytesToHex(arrayWire(1, w.map(canonical))),
          );
        }
        // Infinities send the run through the second pass; the other words are ordinary
        // values that read as a NaN when they are looked at out of step.
        const w = Array.from({ length: n }, (_, i) => [0x7f800000, 0xff800000, 0x00ff8001, 0x7fff7f][i % 4]!);
        expect(encodeInPlace(w, write, width, warm), `${n}`).toBe(bytesToHex(arrayWire(1, w)));
      }
    });
  }

  for (const warm of [false, true]) it(`writeFp64Array${warm ? ", reused encoder," : ""} finds the NaN and touches nothing else`, () => {
    const write = (os: OStream, s: Uint8Array): void =>
      os.writeFp64Array(1, new Float64Array(s.buffer, s.byteOffset, s.length / 8));
    for (const n of LENGTHS) {
      for (let at = 0; at < n; at++) {
        const w: bigint[] = new Array<bigint>(n).fill(0x3ff8000000000000n);
        w[at] = 0xfff0000000000001n;
        expect(encodeInPlace(w, write, 8, warm), `${at} of ${n}`).toBe(
          bytesToHex(arrayWire(1, w.map(canonical))),
        );
      }
      const w = Array.from({ length: n }, (_, i) =>
        [0x7ff0000000000000n, 0xfff0000000000000n, 0x0000fff800000001n, 0x00007ff8ff7fff7fn][i % 4]!);
      expect(encodeInPlace(w, write, 8, warm), `${n}`).toBe(bytesToHex(arrayWire(1, w)));
    }
  });
});

describe("the rule holds in warm, optimised code", () => {
  // V8 may change the bits of a NaN once a function is optimised, so the writers run
  // hot here, on ordinary values, before a NaN reaches them.
  it("scalar and array, both widths", () => {
    const os = new OStream(new Uint8Array(1 << 14));
    const f32 = floatsOf(EXACT32);
    const f64 = floatsOf(EXACT64);
    const all = (nan32: number, nan64: number, a32: Float32Array, a64: Float64Array): void => {
      os.reset();
      os.writeFp32(1, nan32);
      os.writeFp64(2, nan64);
      os.writeFp32Array(3, a32);
      os.writeFp64Array(4, a64);
    };
    for (let i = 0; i < 30_000; i++) all(i, i, f32, f64);

    const w32 = [0xff800001, ...EXACT32];
    const w64 = [0xfff0000000000001n, ...EXACT64];
    const n32 = floatsOf(w32);
    const n64 = floatsOf(w64);
    for (let i = 0; i < 100; i++) {
      all(n32[0]!, n64[0]!, n32, n64);
      expect(bytesToHex(os.bytes())).toBe(
        bytesToHex(scalarWire(1, CANONICAL32)) +
          bytesToHex(scalarWire(2, CANONICAL64)) +
          bytesToHex(arrayWire(3, w32.map(canonical))) +
          bytesToHex(arrayWire(4, w64.map(canonical))),
      );
    }
  });
});

describe("the JS kernel packs the canonical NaN", () => {
  afterEach(() => {
    vi.doUnmock("../src/varint/bits64.js");
    vi.resetModules();
    setKernel(jsKernel);
  });

  it("at the element-by-element route of a big-endian host", async () => {
    // A block copy of a typed array is right on a little-endian host only. Pretending
    // the low half comes second sends the kernel down its other route, which is
    // independent of the byte order and so gives the same bytes here.
    vi.resetModules();
    vi.doMock("../src/varint/bits64.js", async (original) => ({
      ...(await original<typeof import("../src/varint/bits64.js")>()),
      LO: 1,
      HI: 0,
    }));
    const { jsKernel: other } = await import("../src/backend/js.js");
    expect(other).not.toBe(jsKernel);
    setKernel(other);
    const w32 = Array.from({ length: 2 * FP32_HANDLE_MIN }, (_, i) =>
      i % 9 === 0 ? 0x7f800001 : EXACT32[i % EXACT32.length]!);
    const w64 = Array.from({ length: 2 * FP64_HANDLE_MIN }, (_, i) =>
      i % 9 === 0 ? 0x7ff0000000000001n : EXACT64[i % EXACT64.length]!);
    const os = growingOStream();
    os.writeFp32Array(1, floatsOf(w32));
    os.writeFp64Array(2, floatsOf(w64));
    expect(bytesToHex(os.bytes())).toBe(
      bytesToHex(arrayWire(1, w32.map(canonical))) + bytesToHex(arrayWire(2, w64.map(canonical))),
    );
  });
});

const DRIVERS: [string, (bytes: Uint8Array, visitor: Visitor) => void][] = [
  ["whole", (bytes, visitor) => decode(bytes, visitor)],
  ["byte by byte", (bytes, visitor) => {
    const is = new IStream(visitor);
    for (let i = 0; i < bytes.length; i++) is.feed(bytes.subarray(i, i + 1));
  }],
];

describe("every NaN pattern decodes to a NaN and re-encodes canonically (§6.5)", () => {
  /** Re-encode through the values, the way a generated message does. */
  function reencode(wire: Uint8Array, drive: (b: Uint8Array, v: Visitor) => void): string {
    const os = growingOStream();
    let f32: Float32Array | null = null;
    let f64: Float64Array | null = null;
    drive(wire, {
      fp32(id, value) {
        expect(value).toBeNaN();
        os.writeFp32(id, value);
      },
      fp64(id, value) {
        expect(value).toBeNaN();
        os.writeFp64(id, value);
      },
      arrayBulk(_id, kind, count) {
        if (kind === ArrayKind.Fp32) return { f32: (f32 = new Float32Array(count)) };
        return { f64: (f64 = new Float64Array(count)) };
      },
      arrayEnd(id) {
        if (f32 !== null) os.writeFp32Array(id, f32);
        if (f64 !== null) os.writeFp64Array(id, f64);
      },
    });
    for (const a of [f32, f64] as (Float32Array | Float64Array | null)[]) {
      if (a !== null) expect(a[0]).toBeNaN();
    }
    return bytesToHex(os.bytes());
  }

  /** Re-encode through the raw words and the raw writers. */
  function transcode(wire: Uint8Array, drive: (b: Uint8Array, v: Visitor) => void): string {
    const os = growingOStream();
    drive(wire, new TranscodeVisitor(os));
    return bytesToHex(os.bytes());
  }

  for (const [name, drive] of DRIVERS) {
    for (const [what, bits] of [...NAN32, ...NAN64] as [string, FloatBits][]) {
      const width = typeof bits === "number" ? "fp32" : "fp64";
      it(`${width} ${what}, ${name}`, () => {
        const exact: readonly FloatBits[] = width === "fp32" ? EXACT32 : EXACT64;
        const scalar = scalarWire(5, bits);
        const array = arrayWire(6, [bits, ...exact, bits]);
        const wantScalar = bytesToHex(scalarWire(5, canonical(bits)));
        const wantArray = bytesToHex(arrayWire(6, [canonical(bits), ...exact, canonical(bits)]));
        for (const again of [reencode, transcode]) {
          expect(again(scalar, drive)).toBe(wantScalar);
          expect(again(array, drive)).toBe(wantArray);
        }
      });
    }
  }
});
