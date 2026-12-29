/**
 * The default, pure-TypeScript {@link Kernel}.
 *
 * Always available — no native dependency, no WebAssembly — so SofaBuffers runs
 * unchanged in Node.js, browsers, Electron and bundled builds. Importing this
 * module registers it as the default kernel (idempotently); a native or WASM
 * kernel can later override it via {@link setKernel}.
 */

import { argumentError } from "../errors.js";
import { FP32_COPY_MIN, FP32_HANDLE_MIN, FP64_HANDLE_MIN } from "../constants.js";
import { HI, LO, S_U32, splitI64, splitU64 } from "../varint/bits64.js";
import { encodeVarintLoHi, encodeVarintNum } from "../varint/leb128.js";
import {
  copyFloats,
  firstNaN,
  patchFp32NaNs,
  patchFp64NaNs,
  toBigInt,
} from "../varint/num64.js";
import { encodeZigzagVarintLoHi } from "../varint/zigzag.js";
import type { Kernel } from "./kernel.js";

// Largest signed magnitude whose zig-zag (|v|*2) stays an exact integer.
const SIGNED_FAST_MAX = 0x10_0000_0000_0000; // 2^52

// Every `NaN` goes out in its canonical encoding (CORELIB_PLAN §4.6), and an array
// almost never holds one, so the packers below test whole runs instead of each element:
// they add the elements up, and a sum with a `NaN` in it is a `NaN`. Only then does a
// second pass look for the `NaN`s and overwrite them: the bytes of every other element
// are already right. That pass looks at the written bytes and not at the source again,
// because the source may be a view of the memory the run was just written to.
//
// Callgrind, Node 24, Ir per element of a 1,000-element run: an fp64 `number[]` costs
// 20.6 without any test, 21.2 with the sum, and 44.1 with a branch per element. A
// typed array is searched first and then copied as a block, 9.9 (fp32) and 8.9 (fp64)
// against 23.9 and 23.6 for the element loop without a test; a branchless select per
// element is 27.9.

/** Elements a long `number[]` run writes between two `NaN` tests. */
const NAN_BLOCK = 256;

// One 8-byte scratch for the element loops, which hold these views in locals: the
// bundler turns a module `const` into a `var`, which the JIT then loads and checks
// again for every element.
const ELEM = new ArrayBuffer(8);
const ELEM_U32 = new Uint32Array(ELEM);
const ELEM_F32 = new Float32Array(ELEM);
const ELEM_VIEW = new DataView(ELEM);
const ELEM_BYTES = new Uint8Array(ELEM);

/**
 * `packFp32Array` for a short run through `view`, a `DataView` over the memory of `out`
 * from `out[0]` on: one store per element instead of one per byte. Ascending, so a source
 * in that same memory is read before it is written over: it cannot start in front of the
 * run, because the array's own header would have destroyed it.
 */
export function packFp32View(
  view: DataView,
  values: ArrayLike<number>,
  out: Uint8Array,
  pos: number,
): number {
  const n = values.length;
  let p = pos;
  let sum = 0;
  // One loop per container, as in the kernel below.
  if (values instanceof Float32Array) {
    for (let i = 0; i < n; i++) {
      const v = values[i]!;
      sum += v;
      view.setFloat32(p, v, true);
      p += 4;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const v = values[i]!;
      sum += v;
      view.setFloat32(p, v, true);
      p += 4;
    }
  }
  return sum === sum ? p : patchFp32NaNs(out, pos, p, view);
}

/** The fp64 twin of {@link packFp32View}. */
export function packFp64View(
  view: DataView,
  values: ArrayLike<number>,
  out: Uint8Array,
  pos: number,
): number {
  const n = values.length;
  let p = pos;
  let sum = 0;
  if (values instanceof Float64Array) {
    for (let i = 0; i < n; i++) {
      const v = values[i]!;
      sum += v;
      view.setFloat64(p, v, true);
      p += 8;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const v = values[i]!;
      sum += v;
      view.setFloat64(p, v, true);
      p += 8;
    }
  }
  return sum === sum ? p : patchFp64NaNs(out, pos, p, view);
}

/**
 * The default, pure-TypeScript {@link Kernel} — active until {@link setKernel}
 * installs another. It implements the bulk encoder transforms with no native or
 * WebAssembly dependency, so it works in every environment.
 */
export const jsKernel: Kernel = {
  name: "js",

  encodeUnsignedVarints(values, out, pos) {
    const n = values.length;
    // An EXACT-WIDTH source settles every per-element guard statically: a
    // `Uint16Array` holds nothing but an integer in 0..65535, so the `typeof`,
    // the sign, the safe-integer bound and the `Number.isInteger` below are all
    // true for every element and belong outside the loop rather than in it. The
    // element load is unboxed too, and the array never changes element kind the
    // way a `number[]` does when a value leaves the small-integer range.
    //
    // Three identity compares, once per array. `u64` is deliberately absent:
    // a `BigUint64Array` element is a `bigint` and would still need the split.
    const ctor = (values as object).constructor;
    // A 64-bit typed source carries its elements as two 32-bit words in memory,
    // and a `Uint32Array` over the same buffer reads them without materialising
    // the `bigint` that indexing the array itself would produce. The varint is
    // then emitted from the halves, exactly as the scalar Long writers do.
    if (ctor === BigUint64Array) {
      const a = values as unknown as BigUint64Array;
      const h = new Uint32Array(a.buffer, a.byteOffset, a.length * 2);
      for (let i = 0; i < n; i++) {
        pos = encodeVarintLoHi(h[i * 2 + LO]!, h[i * 2 + HI]!, out, pos);
      }
      return pos;
    }
    if (ctor === Uint8Array || ctor === Uint16Array || ctor === Uint32Array) {
      const a = values as unknown as Uint32Array;
      for (let i = 0; i < n; i++) {
        let v = a[i]!;
        while (v > 0x7f) {
          out[pos++] = (v & 0x7f) | 0x80;
          v >>>= 7;
        }
        out[pos++] = v;
      }
      return pos;
    }
    for (let i = 0; i < n; i++) {
      const v = values[i]!;
      // Number elements (u8..u32 and any small u64) skip bigint entirely.
      if (typeof v === "number" && v >= 0 && v <= Number.MAX_SAFE_INTEGER && Number.isInteger(v)) {
        pos = encodeVarintNum(v, out, pos);
        continue;
      }
      // Anything else goes through the unsigned 64-bit scratch, whose store
      // yields both halves at ~1/28th the cost of a mask-and-shift split
      // (bits64) *and* range-checks in the same breath: `splitU64` reloads the
      // stored value and compares, which differs from the input exactly when it
      // was negative or ≥ 2^64. An element outside the domain (§6.2) is a caller
      // mistake and must be rejected, not reduced modulo 2^64 — the same answer
      // the element-at-a-time streaming path in OStream gives (#106).
      const b = toBigInt(v);
      if (!splitU64(b)) throw argumentError(`unsigned value ${b} out of range`);
      let lo = S_U32[LO]!;
      const hi = S_U32[HI]!;
      // The body of `encodeVarintLoHi`, inlined. This is the one place the
      // duplication earns its keep: it is the innermost loop of the whole
      // encoder, and the JIT does not inline the shared helper at this size, so
      // the call costs ~10% of the per-element budget. `kernelParity` in
      // test/kernel.test.ts pins these bytes against the shared helper over a
      // wide value corpus, so the two cannot drift.
      if (hi === 0) {
        while (lo > 0x7f) {
          out[pos++] = (lo & 0x7f) | 0x80;
          lo >>>= 7;
        }
        out[pos++] = lo;
        continue;
      }
      out[pos++] = (lo & 0x7f) | 0x80;
      out[pos++] = ((lo >>> 7) & 0x7f) | 0x80;
      out[pos++] = ((lo >>> 14) & 0x7f) | 0x80;
      out[pos++] = ((lo >>> 21) & 0x7f) | 0x80;
      const b4 = (lo >>> 28) | ((hi & 0x07) << 4);
      let h = hi >>> 3;
      if (h === 0) {
        out[pos++] = b4;
        continue;
      }
      out[pos++] = b4 | 0x80;
      while (h > 0x7f) {
        out[pos++] = (h & 0x7f) | 0x80;
        h >>>= 7;
      }
      out[pos++] = h;
    }
    return pos;
  },

  encodeSignedVarints(values, out, pos) {
    // The signed twin of the exact-width arm above. Zig-zag on an `Int32Array`
    // element cannot leave 32 bits — `-2^31` maps to `2^32-1` — so the whole
    // 64-bit split and its domain check are unreachable for this source.
    const ctorS = (values as object).constructor;
    if (ctorS === BigInt64Array) {
      const a = values as unknown as BigInt64Array;
      const h = new Uint32Array(a.buffer, a.byteOffset, a.length * 2);
      for (let i = 0; i < a.length; i++) {
        pos = encodeZigzagVarintLoHi(h[i * 2 + LO]!, h[i * 2 + HI]!, out, pos);
      }
      return pos;
    }
    if (ctorS === Int8Array || ctorS === Int16Array || ctorS === Int32Array) {
      const a = values as unknown as Int32Array;
      const n = a.length;
      for (let i = 0; i < n; i++) {
        const x = a[i]!;
        let z = ((x << 1) ^ (x >> 31)) >>> 0;
        while (z > 0x7f) {
          out[pos++] = (z & 0x7f) | 0x80;
          z >>>= 7;
        }
        out[pos++] = z;
      }
      return pos;
    }
    for (let i = 0; i < values.length; i++) {
      const v = values[i]!;
      if (typeof v === "number" && v >= -SIGNED_FAST_MAX && v <= SIGNED_FAST_MAX && Number.isInteger(v)) {
        pos = encodeVarintNum(v >= 0 ? v * 2 : -v * 2 - 1, out, pos);
      } else {
        // As in encodeUnsignedVarints, the signed scratch round-trip is both
        // the §6.2 domain check and the split: an element outside
        // `-2^63 .. 2^63 - 1` is rejected rather than wrapped (#106). Zig-zag
        // then runs on the two halves, producing the very same bytes as
        // `zigzagEncode` in `bigint` with nothing allocated.
        const b = toBigInt(v);
        if (!splitI64(b)) throw argumentError(`signed value ${b} out of range`);
        pos = encodeZigzagVarintLoHi(S_U32[LO]!, S_U32[HI]!, out, pos);
      }
    }
    return pos;
  },

  // A long run from a typed array of the same width is copied as a block, through one
  // `Uint8Array` over the source. Any other long run takes one `DataView` over the
  // destination, once it is long enough to pay for it. Both are language-forced
  // handles of CORELIB_PLAN §6.6.2: they carry no message bytes (the storage is the
  // caller's) and no wire number sizes them.
  //
  // The threshold is arithmetic, not taste. Measured on Node 24:
  // `new DataView(buf.buffer, off, len)` costs **129 ns**, while the handle saves
  // 1.9 ns per `fp32` (4.11 -> 2.23) and 7.3 ns per `fp64` (10.48 -> 3.20). So it
  // breaks even at ~68 `fp32` and ~18 `fp64` elements; below that the scratch route
  // wins, and a two-element array through a handle is a pessimisation.
  packFp32Array(values, out, pos) {
    const n = values.length;
    let p = pos;
    if (values instanceof Float32Array && n >= FP32_COPY_MIN && LO === 0) {
      return copyFloats(values, firstNaN(values), out, pos);
    }
    if (n < FP32_HANDLE_MIN || values instanceof Float32Array) {
      const f = ELEM_F32;
      const w = ELEM_U32;
      let sum = 0;
      // One loop per container: the element load in each then sees one array layout. No
      // handle over a short typed source: reading its `buffer` moves a small on-heap
      // typed array's storage off the heap.
      if (values instanceof Float32Array) {
        for (let i = 0; i < n; i++) {
          const v = values[i]!;
          sum += v;
          f[0] = v;
          const bits = w[0]!;
          out[p] = bits;
          out[p + 1] = bits >>> 8;
          out[p + 2] = bits >>> 16;
          out[p + 3] = bits >>> 24;
          p += 4;
        }
      } else {
        for (let i = 0; i < n; i++) {
          const v = values[i]!;
          sum += v;
          f[0] = v;
          const bits = w[0]!;
          out[p] = bits;
          out[p + 1] = bits >>> 8;
          out[p + 2] = bits >>> 16;
          out[p + 3] = bits >>> 24;
          p += 4;
        }
      }
      return sum === sum ? p : patchFp32NaNs(out, pos, p);
    }
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let i = 0; i < n; ) {
      const end = Math.min(n, i + NAN_BLOCK);
      const from = p;
      let sum = 0;
      for (; i < end; i++) {
        const v = values[i]!;
        sum += v;
        dv.setFloat32(p, v, true);
        p += 4;
      }
      if (sum !== sum) patchFp32NaNs(out, from, p, dv);
    }
    return p;
  },

  packFp64Array(values, out, pos) {
    const n = values.length;
    let p = pos;
    if (n < FP64_HANDLE_MIN) {
      const f = ELEM_VIEW;
      const b = ELEM_BYTES;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const v = values[i]!;
        sum += v;
        f.setFloat64(0, v, true);
        out[p] = b[0]!;
        out[p + 1] = b[1]!;
        out[p + 2] = b[2]!;
        out[p + 3] = b[3]!;
        out[p + 4] = b[4]!;
        out[p + 5] = b[5]!;
        out[p + 6] = b[6]!;
        out[p + 7] = b[7]!;
        p += 8;
      }
      return sum === sum ? p : patchFp64NaNs(out, pos, p);
    }
    if (LO === 0 && values instanceof Float64Array) return copyFloats(values, firstNaN(values), out, pos);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let i = 0; i < n; ) {
      const end = Math.min(n, i + NAN_BLOCK);
      const from = p;
      let sum = 0;
      for (; i < end; i++) {
        const v = values[i]!;
        sum += v;
        dv.setFloat64(p, v, true);
        p += 8;
      }
      if (sum !== sum) patchFp64NaNs(out, from, p, dv);
    }
    return p;
  },
};
