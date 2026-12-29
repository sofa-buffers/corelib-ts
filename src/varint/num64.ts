/**
 * 64-bit and IEEE-754 helpers.
 *
 * `bigint` coercion plus the float **bit** helpers: the conversions between an
 * IEEE-754 value and its little-endian wire bits, over one shared
 * {@link DataView}. The format stores `fp32` / `fp64` little-endian regardless of
 * host byte order, which a `DataView` gives us for free (the `littleEndian`
 * argument is passed explicitly everywhere).
 *
 * A single float goes through the shared scratch: one `DataView` construction costs
 * ~129 ns on Node 24, about sixteen `fp64` reads, so a handle over the caller's
 * buffer (CORELIB_PLAN §6.6.2) only pays for a *bulk* run — which is where the
 * kernel and the decoder's array drain take one, and nowhere else.
 */

import { argumentError } from "../errors.js";
import { HI, LO } from "./bits64.js";

// One 8-byte scratch, viewed two ways: the `DataView` performs the IEEE-754
// conversion with an explicit little-endian flag (so the wire stays
// little-endian on any host, §4), and the `Uint8Array` alias moves the bytes.
// Reading through the alias rather than `DataView.getUint8` turns each byte
// into a plain typed-array load instead of a method call.
const SCRATCH_BUF = new ArrayBuffer(8);
const SCRATCH = new DataView(SCRATCH_BUF);
const SCRATCH_U32 = new Uint32Array(SCRATCH_BUF);
const SCRATCH_F32 = new Float32Array(SCRATCH_BUF, 0, 1);
const SCRATCH_F64 = new Float64Array(SCRATCH_BUF);

/**
 * Coerce a `number | bigint` to a `bigint`, rejecting non-integers.
 *
 * A fractional, `NaN` or infinite `number` at an integer surface is a caller
 * mistake in exactly the sense of CORELIB_PLAN §6.3's `InvalidArgument`, and so
 * is reported the way every other encoder rejection is: a {@link SofabError}
 * carrying {@link SofabErrorCode.Argument}. It used to escape as a bare
 * `RangeError`, which the documented `catch (e) { if (e instanceof SofabError) }`
 * pattern never sees (corelib-ts#111).
 */
export function toBigInt(value: number | bigint): bigint {
  if (typeof value === "bigint") return value;
  if (!Number.isInteger(value)) {
    throw argumentError(`expected an integer, got ${value}`);
  }
  return BigInt(value);
}

// The canonical `NaN` (CORELIB_PLAN §4.6) is the one encoding every `NaN` is written
// in, whatever its sign, kind or payload. The writers test the bits of a value and
// then emit constants; they never pass on the bits of a `NaN` they were handed,
// because a JS engine may change those on any load or store (§6.5).
//
// The writers of a `NaN` are functions of their own and not a `bits = ...` in the
// packers: that assignment cost 14-19% on every scalar float field, while the shape
// below adds nothing to it (Callgrind, Node 24).

/** The canonical fp32 `NaN` as its 32-bit word. */
export const FP32_NAN = 0x7fc00000;
/** Bytes 4..7 of the canonical fp64 `NaN` as a 32-bit word; bytes 0..3 are zero. */
export const FP64_NAN_HI = 0x7ff80000;

/** True when `bits`, an fp32 as its 32-bit word, is a `NaN` of any kind. */
export function isFp32NaN(bits: number): boolean {
  return (bits & 0x7fffffff) > 0x7f800000;
}

/** True when `lo` / `hi`, an fp64 as its two 32-bit words, is a `NaN` of any kind. */
export function isFp64NaN(lo: number, hi: number): boolean {
  const h = hi & 0x7fffffff;
  return h >= 0x7ff00000 && (h > 0x7ff00000 || lo !== 0);
}

/** Write the canonical fp32 `NaN`, `0x7FC00000`; returns `pos + 4`. */
export function packFp32NaN(out: Uint8Array, pos: number): number {
  out[pos] = 0;
  out[pos + 1] = 0;
  out[pos + 2] = 0xc0;
  out[pos + 3] = 0x7f;
  return pos + 4;
}

/** Write the canonical fp64 `NaN`, `0x7FF8000000000000`; returns `pos + 8`. */
export function packFp64NaN(out: Uint8Array, pos: number): number {
  out[pos] = 0;
  out[pos + 1] = 0;
  out[pos + 2] = 0;
  out[pos + 3] = 0;
  out[pos + 4] = 0;
  out[pos + 5] = 0;
  out[pos + 6] = 0xf8;
  out[pos + 7] = 0x7f;
  return pos + 8;
}

/** Make the written fp32 whose top byte is `out[top]` the canonical `NaN` if it is a `NaN`. */
function patchFp32At(out: Uint8Array, top: number): void {
  if ((out[top]! & 0x7f) !== 0x7f) return;
  const b = out[top - 1]!;
  if (b > 0x80 || (b === 0x80 && (out[top - 2]! | out[top - 3]!) !== 0)) packFp32NaN(out, top - 3);
}

/** The fp64 twin of {@link patchFp32At}. */
function patchFp64At(out: Uint8Array, top: number): void {
  if ((out[top]! & 0x7f) !== 0x7f) return;
  const b = out[top - 1]!;
  if (
    b > 0xf0 ||
    (b === 0xf0 &&
      (out[top - 2]! | out[top - 3]! | out[top - 4]! | out[top - 5]! | out[top - 6]! | out[top - 7]!) !== 0)
  ) {
    packFp64NaN(out, top - 7);
  }
}

/**
 * Bytes a run needs before {@link patchFp32NaNs} and {@link patchFp64NaNs} take a
 * `DataView` of their own for it (CORELIB_PLAN §6.6.2), which costs ~129 ns.
 */
const PATCH_VIEW_MIN = 256;

/**
 * Put the canonical `NaN` in place of every `NaN` among the fp32 elements already
 * written at `out[pos .. end)`; returns `end`. `view`, if the caller has one, is a
 * `DataView` over the memory of `out` from `out[0]` on.
 *
 * It tests the written bytes, not the source again: the source may be a view of the
 * memory the run was written to, and then no longer holds its elements. A sum with a
 * `NaN` in it is a `NaN`, so four elements take one test. ~0.7 ns per element, and ~1 ns
 * where every element is a `NaN` (Node 24).
 */
export function patchFp32NaNs(out: Uint8Array, pos: number, end: number, view?: DataView): number {
  let p = pos;
  if (view === undefined) {
    if (end - pos < PATCH_VIEW_MIN) {
      for (let top = pos + 3; top < end; top += 4) patchFp32At(out, top);
      return end;
    }
    view = new DataView(out.buffer, out.byteOffset);
  }
  for (; p < end - 12; p += 16) {
    const a = view.getFloat32(p, true);
    const b = view.getFloat32(p + 4, true);
    const c = view.getFloat32(p + 8, true);
    const d = view.getFloat32(p + 12, true);
    const sum = a + b + c + d;
    if (sum !== sum) {
      if (a !== a) view.setUint32(p, 0x7fc00000, true);
      if (b !== b) view.setUint32(p + 4, 0x7fc00000, true);
      if (c !== c) view.setUint32(p + 8, 0x7fc00000, true);
      if (d !== d) view.setUint32(p + 12, 0x7fc00000, true);
    }
  }
  for (; p < end; p += 4) {
    const v = view.getFloat32(p, true);
    if (v !== v) view.setUint32(p, 0x7fc00000, true);
  }
  return end;
}

/** The fp64 twin of {@link patchFp32NaNs}. */
export function patchFp64NaNs(out: Uint8Array, pos: number, end: number, view?: DataView): number {
  let p = pos;
  if (view === undefined) {
    if (end - pos < PATCH_VIEW_MIN) {
      for (let top = pos + 7; top < end; top += 8) patchFp64At(out, top);
      return end;
    }
    view = new DataView(out.buffer, out.byteOffset);
  }
  for (; p < end - 24; p += 32) {
    const a = view.getFloat64(p, true);
    const b = view.getFloat64(p + 8, true);
    const c = view.getFloat64(p + 16, true);
    const d = view.getFloat64(p + 24, true);
    const sum = a + b + c + d;
    if (sum !== sum) {
      if (a !== a) view.setBigUint64(p, 0x7ff8000000000000n, true);
      if (b !== b) view.setBigUint64(p + 8, 0x7ff8000000000000n, true);
      if (c !== c) view.setBigUint64(p + 16, 0x7ff8000000000000n, true);
      if (d !== d) view.setBigUint64(p + 24, 0x7ff8000000000000n, true);
    }
  }
  for (; p < end; p += 8) {
    const v = view.getFloat64(p, true);
    if (v !== v) view.setBigUint64(p, 0x7ff8000000000000n, true);
  }
  return end;
}

/**
 * Write an fp32 held as its 32-bit word into `out` at `pos`, little-endian; returns
 * `pos + 4`. Any `NaN` is written as the canonical one.
 */
export function packFp32Bits(out: Uint8Array, pos: number, bits: number): number {
  if (isFp32NaN(bits)) return packFp32NaN(out, pos);
  out[pos] = bits;
  out[pos + 1] = bits >>> 8;
  out[pos + 2] = bits >>> 16;
  out[pos + 3] = bits >>> 24;
  return pos + 4;
}

/** The fp64 twin of {@link packFp32Bits}, from the two 32-bit words; returns `pos + 8`. */
export function packFp64Bits(out: Uint8Array, pos: number, lo: number, hi: number): number {
  if (isFp64NaN(lo, hi)) return packFp64NaN(out, pos);
  out[pos] = lo;
  out[pos + 1] = lo >>> 8;
  out[pos + 2] = lo >>> 16;
  out[pos + 3] = lo >>> 24;
  out[pos + 4] = hi;
  out[pos + 5] = hi >>> 8;
  out[pos + 6] = hi >>> 16;
  out[pos + 7] = hi >>> 24;
  return pos + 8;
}

/**
 * Write `value` as a little-endian fp32 into `out` at `pos`; returns `pos + 4`. Any
 * `NaN` is written as the canonical one.
 *
 * The test and the stores are spelled out here and in {@link packFp64}, instead of a
 * call to {@link packFp32Bits}: these two run for every scalar float, and the extra
 * level of inlining cost 4% of the whole field write.
 */
export function packFp32(out: Uint8Array, pos: number, value: number): number {
  // Same-width aliases of one word, as in fp32FromBits: no byte order is involved. In
  // packFp64 the two halves would need the host's order, and a `DataView` is cheaper.
  SCRATCH_F32[0] = value;
  const bits = SCRATCH_U32[0]!;
  if ((bits & 0x7fffffff) > 0x7f800000) return packFp32NaN(out, pos);
  out[pos] = bits;
  out[pos + 1] = bits >>> 8;
  out[pos + 2] = bits >>> 16;
  out[pos + 3] = bits >>> 24;
  return pos + 4;
}

/** The fp64 twin of {@link packFp32}; returns `pos + 8`. */
export function packFp64(out: Uint8Array, pos: number, value: number): number {
  SCRATCH.setFloat64(0, value, true);
  const lo = SCRATCH.getUint32(0, true);
  const hi = SCRATCH.getUint32(4, true);
  const h = hi & 0x7fffffff;
  if (h >= 0x7ff00000 && (h > 0x7ff00000 || lo !== 0)) return packFp64NaN(out, pos);
  out[pos] = lo;
  out[pos + 1] = lo >>> 8;
  out[pos + 2] = lo >>> 16;
  out[pos + 3] = lo >>> 24;
  out[pos + 4] = hi;
  out[pos + 5] = hi >>> 8;
  out[pos + 6] = hi >>> 16;
  out[pos + 7] = hi >>> 24;
  return pos + 8;
}

/**
 * Index of the first `NaN` in `values`, or -1. Eight elements per step, because the
 * loop overhead is most of the cost of a scan: a sum with a `NaN` in it is a `NaN`.
 * A sum can also be a `NaN` without one (`+inf` and `-inf`, or fp64 values that
 * overflow both ways), so a step that hits is searched element by element.
 */
export function firstNaN(values: Float32Array | Float64Array): number {
  const n = values.length;
  const n8 = n & ~7;
  let i = 0;
  for (; i < n8; i += 8) {
    const s =
      values[i]! +
      values[i + 1]! +
      values[i + 2]! +
      values[i + 3]! +
      values[i + 4]! +
      values[i + 5]! +
      values[i + 6]! +
      values[i + 7]!;
    if (s !== s) {
      for (let k = i; k < i + 8; k++) if (values[k] !== values[k]) return k;
    }
  }
  for (; i < n; i++) if (values[i] !== values[i]) return i;
  return -1;
}

/**
 * Index of the last `NaN` in `values`, given that the one at `first` is the first.
 * Together the two searches pass over an array with one `NaN` once.
 */
function lastNaN(values: Float32Array | Float64Array, first: number): number {
  let i = values.length - 1;
  for (; i - 7 > first; i -= 8) {
    const s =
      values[i]! +
      values[i - 1]! +
      values[i - 2]! +
      values[i - 3]! +
      values[i - 4]! +
      values[i - 5]! +
      values[i - 6]! +
      values[i - 7]!;
    if (s !== s) {
      for (let k = i; k > i - 8; k--) if (values[k] !== values[k]) return k;
    }
  }
  for (; i > first; i--) if (values[i] !== values[i]) return i;
  return first;
}

/**
 * Copy a typed array of the wire's own element width to `out` at `pos` as a block, then
 * put the canonical `NaN` in place of every `NaN`; returns the position behind it.
 * Little-endian hosts only: there the source already holds the wire bytes.
 *
 * `first` is {@link firstNaN} of `values`, taken by the caller. Both searches run on the
 * source before the copy, because the source may be a view of the memory it is copied
 * to. They bound the stretch between the first and the last `NaN`, so the pass over the
 * written bytes covers that stretch alone.
 */
export function copyFloats(
  values: Float32Array | Float64Array,
  first: number,
  out: Uint8Array,
  pos: number,
): number {
  const size = values.BYTES_PER_ELEMENT;
  const bytes = values.length * size;
  const last = first < 0 ? first : lastNaN(values, first);
  out.set(new Uint8Array(values.buffer, values.byteOffset, bytes), pos);
  if (first >= 0) {
    if (size === 4) patchFp32NaNs(out, pos + first * 4, pos + last * 4 + 4);
    else patchFp64NaNs(out, pos + first * 8, pos + last * 8 + 8);
  }
  return pos + bytes;
}

/**
 * The 4 little-endian wire bytes of `value` as one 32-bit word (byte `k` in bits
 * `8*k`) — the inverse of {@link fp32FromBits}, and the companion to an encoder
 * that must emit those bytes one at a time because its output buffer is smaller
 * than the value (CORELIB_PLAN §5.1). Returning a word rather than a byte view
 * keeps the bytes in the caller's registers, so a flush sink that re-enters the
 * encoder mid-value cannot overwrite them the way a shared scratch would.
 *
 * The bits of a `NaN` come back as they are, here and in the two fp64 halves below;
 * the byte-by-byte writer that takes them applies the canonical `NaN`.
 */
export function fp32Bits(value: number): number {
  SCRATCH.setFloat32(0, value, true);
  return SCRATCH.getUint32(0, true);
}

/** Bytes 0..3 of `value`'s little-endian fp64 image, as a 32-bit word. */
export function fp64BitsLo(value: number): number {
  SCRATCH.setFloat64(0, value, true);
  return SCRATCH.getUint32(0, true);
}

/** Bytes 4..7 of `value`'s little-endian fp64 image, as a 32-bit word. */
export function fp64BitsHi(value: number): number {
  SCRATCH.setFloat64(0, value, true);
  return SCRATCH.getUint32(4, true);
}

/**
 * Reinterpret the 4 little-endian wire bytes of an fp32, packed into one 32-bit
 * word (byte `k` in bits `8*k`), as a `number`. The companion to a resumable
 * decoder that accumulates float bytes into a machine word instead of a
 * per-instance byte array.
 */
export function fp32FromBits(bits: number): number {
  // Same-width aliases of one word: no byte order is involved, so a plain
  // element store + load replaces two `DataView` method calls (which JSC in
  // particular does not inline as well).
  SCRATCH_U32[0] = bits;
  return SCRATCH_F32[0]!;
}

/**
 * A fresh 4-byte companion holding one fp32 word's wire image: the four
 * little-endian bytes of its 32-bit word, byte `k` in bits `8*k`.
 *
 * Generated-layer support, not a codec path: a generated message may keep the four
 * raw wire bytes of an `fp32` `NaN` beside the value, because the `number` a JS host
 * stores it in does not hold the payload bits. The bytes returned here are the ones
 * received. Writing them through `OStream.writeFixlen` still puts the canonical `NaN`
 * on the wire (CORELIB_PLAN §4.6), so re-encoding does not need them. What the decoder
 * hands over is the 32-bit *word*, because a number costs nothing to pass where
 * the byte view it replaced was an allocation per value and a borrowed slice
 * §6.7 forbids; turning that word back into bytes is this function, and it is the
 * same four shifts for every schema (ARCHITECTURE §8).
 *
 * One function and not two. An `into(out, off, bits)` flavour beside it would be
 * the natural companion — it is what the fp32 *array* path would want — but that
 * path was retired before this one moved here (§6.7 killed the view), so the
 * whole family builds this companion per `NaN` scalar and nothing else calls it.
 * Public API with no consumer drifts, so there is exactly one entry point and it
 * allocates: the allocation is per `NaN`, not per field.
 */
export function fp32RawBytes(bits: number): Uint8Array {
  const out = new Uint8Array(4);
  out[0] = bits & 0xff;
  out[1] = (bits >>> 8) & 0xff;
  out[2] = (bits >>> 16) & 0xff;
  out[3] = (bits >>> 24) & 0xff;
  return out;
}

/** Reinterpret the 8 little-endian wire bytes of an fp64, packed into two words. */
export function fp64FromBits(lo: number, hi: number): number {
  // The two halves go to the host's own half order (`LO`/`HI`, probed once).
  SCRATCH_U32[LO] = lo;
  SCRATCH_U32[HI] = hi;
  return SCRATCH_F64[0]!;
}
