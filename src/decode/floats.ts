/**
 * The bulk routes of the decoder's float-array fill: one block copy for a long run, and
 * an element loop per width for a short one.
 */

import { HI, LO } from "../varint/bits64.js";

/**
 * Copy `bytes` wire bytes at `input[i]` over the elements of `out` from index `idx` on.
 *
 * Only for a little-endian host, where the wire bytes are the elements as they are. No
 * element becomes a `number` on the way, so a `NaN` keeps its bits. The two views are
 * language-forced handles of CORELIB_PLAN §6.6.2: they address the caller's chunk and
 * the caller's destination, and live for this call only. The caller has checked that
 * the bytes are there and that `out` holds them.
 */
export function copyElements(
  input: Uint8Array,
  i: number,
  out: Float32Array | Float64Array | Uint32Array,
  idx: number,
  bytes: number,
): void {
  const from = new Uint8Array(input.buffer, input.byteOffset + i, bytes);
  new Uint8Array(out.buffer, out.byteOffset + idx * out.BYTES_PER_ELEMENT, bytes).set(from);
}

/** Elements {@link readFp64s} moves per step. */
const BATCH = 8;
const BATCH_BUF = new ArrayBuffer(BATCH * 8);
const BATCH_U32 = new Uint32Array(BATCH_BUF);
const BATCH_F32 = new Float32Array(BATCH_BUF);
const BATCH_F64 = new Float64Array(BATCH_BUF);

/**
 * Read `run` fp64 elements at `input[i]` into `out` from index `idx` on.
 *
 * A double is stored to the scratch as two words and loaded as one value, and a load
 * that spans two stores still in flight makes the CPU wait for both. Storing a batch
 * first and loading it afterwards pays that wait once per batch: 5.4 ns per element
 * instead of 9.6 (Node 24).
 */
export function readFp64s(
  input: Uint8Array,
  i: number,
  out: Float64Array,
  idx: number,
  run: number,
): void {
  // Held in locals: the bundler turns a module `const` into a `var`, which the JIT
  // then loads and checks again for every element.
  const words = BATCH_U32;
  const values = BATCH_F64;
  const end = idx + run;
  while (idx < end) {
    const m = Math.min(BATCH, end - idx);
    for (let k = 0; k < m; k++) {
      words[2 * k + LO] =
        input[i]! | (input[i + 1]! << 8) | (input[i + 2]! << 16) | (input[i + 3]! << 24);
      words[2 * k + HI] =
        input[i + 4]! | (input[i + 5]! << 8) | (input[i + 6]! << 16) | (input[i + 7]! << 24);
      i += 8;
    }
    for (let k = 0; k < m; k++) out[idx + k] = values[k]!;
    idx += m;
  }
}

/**
 * Read up to `run` fp32 elements at `input[i]` into `out` from index `idx` on, and
 * stop in front of the first `NaN`; returns how many were read. A `NaN` would not keep
 * its bits on the way through a `number`, so the caller stores it by its word.
 */
export function readFp32s(
  input: Uint8Array,
  i: number,
  out: Float32Array,
  idx: number,
  run: number,
): number {
  const words = BATCH_U32;
  const values = BATCH_F32;
  for (let k = 0; k < run; k++) {
    const w = input[i]! | (input[i + 1]! << 8) | (input[i + 2]! << 16) | (input[i + 3]! << 24);
    if ((w & 0x7fffffff) > 0x7f800000) return k;
    words[0] = w;
    out[idx + k] = values[0]!;
    i += 4;
  }
  return run;
}
