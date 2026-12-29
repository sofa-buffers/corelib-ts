/**
 * The acceleration seam.
 *
 * The encoder's bulk array paths run through a {@link Kernel} — a small set of
 * self-contained, buffer-oriented transforms over a region the caller has
 * already sized. The default {@link "./js"} kernel is pure TypeScript and works
 * everywhere, and is the active kernel unless the caller replaces it: no
 * accelerated build is published, and this interface is the entire seam for one
 * (#115). A C++ (N-API) or WebAssembly build implements the same interface and
 * is swapped in with {@link setKernel} — the caller loads its own module and
 * hands over the kernel it builds — for a speed-up with **no change to the
 * public API**. The boundary is deliberately *bulk* (a whole
 * array per call, into guaranteed capacity) so the cost of crossing into native
 * code is amortised — never one call per element.
 */

import { jsKernel } from "./js.js";

/**
 * Bulk transforms used on the encoder's fast path.
 *
 * Every method writes into `out` starting at `pos` and returns the position just
 * past the last byte written.
 *
 * **`out.length` is the bound, and the only one.** The two packers are handed a
 * region the caller has already sized exactly (4 or 8 bytes an element, a number
 * the caller can compute), so for them "enough room" is a guarantee. The two
 * *varint* kernels are not: a varint's length depends on the value, so the caller
 * cannot know the size without encoding it, and asking the source how wide its
 * elements are is exactly the guess that silently truncated messages (§5.1). So a
 * varint kernel must
 *
 * * **never write at or past `out.length`**, and
 * * **keep counting anyway**, returning the position it *would* have reached.
 *
 * The caller compares that against `out.length`: past the end means the message
 * does not fit, which in the block mode is `BUFFER_FULL` — the answer that mode
 * exists to give. The JS kernel satisfies this for free (a typed-array store past
 * the end is dropped while `pos` keeps advancing); a native or WebAssembly kernel
 * must implement it deliberately, counting the remaining elements without storing. Headers, counts and flushing stay in the stream classes; a kernel
 * only moves bytes — with one obligation it cannot delegate, because it is the
 * only code that ever looks at the elements: **the integer kernels must reject
 * an element outside the 64-bit value domain** (CORELIB_PLAN §6.2 — `0 .. 2^64
 * - 1` unsigned, `-2^63 .. 2^63 - 1` signed) by throwing `argumentError`,
 * rather than reducing it modulo 2^64. The stream classes range-check the same
 * values on their element-at-a-time streaming path, so a kernel that skipped
 * the check would make the wire depend on which constructor the caller used
 * (#106). The check is one store, one load and one compare on the `bigint`
 * branch (`splitU64` / `splitI64`); the `number` fast paths are already gated
 * on the domain and pay nothing.
 *
 * **The two packers have one such obligation too: every `NaN` element goes out as
 * the canonical `NaN`** (CORELIB_PLAN §4.6 — `0x7FC00000` for an fp32,
 * `0x7FF8000000000000` for an fp64), whatever its bits in the source. Every other
 * element keeps its exact bits. The stream classes do not look at the elements of a
 * run they hand to a kernel.
 */
export interface Kernel {
  /** A short identifier, surfaced in diagnostics and the parity tests. */
  readonly name: string;

  /** Encode each element as an unsigned varint. */
  encodeUnsignedVarints(
    values: ArrayLike<number | bigint>,
    out: Uint8Array,
    pos: number,
  ): number;

  /** Zig-zag then varint-encode each element. */
  encodeSignedVarints(
    values: ArrayLike<number | bigint>,
    out: Uint8Array,
    pos: number,
  ): number;

  /** Pack each element as a little-endian fp32 (4 bytes), any `NaN` as the canonical one. */
  packFp32Array(values: ArrayLike<number>, out: Uint8Array, pos: number): number;

  /** Pack each element as a little-endian fp64 (8 bytes), any `NaN` as the canonical one. */
  packFp64Array(values: ArrayLike<number>, out: Uint8Array, pos: number): number;
}

// Initialised directly (not via an import side effect) so that bundlers honouring
// the package's `"sideEffects": false` can never tree-shake the default away.
let active: Kernel = jsKernel;

/** Install `kernel` as the active acceleration backend. */
export function setKernel(kernel: Kernel): void {
  validateKernel(kernel);
  active = kernel;
}

/** The currently active kernel (the JS kernel until something replaces it). */
export function getKernel(): Kernel {
  return active;
}

/** Throws if `kernel` is missing a required method — used by {@link setKernel}. */
function validateKernel(kernel: Kernel): void {
  const required: (keyof Kernel)[] = [
    "encodeUnsignedVarints",
    "encodeSignedVarints",
    "packFp32Array",
    "packFp64Array",
  ];
  for (const m of required) {
    if (typeof kernel[m] !== "function") {
      throw new TypeError(`kernel "${kernel?.name}" is missing ${String(m)}()`);
    }
  }
}
