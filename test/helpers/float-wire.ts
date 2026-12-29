/**
 * Float fields built byte by byte, without the encoder: the decode tests need `NaN`
 * patterns on the wire that the encoder never writes (CORELIB_PLAN §4.6).
 */

import { FixlenSubtype, WireType } from "../../src/index.js";

/** An fp32 as its 32-bit word, or an fp64 as its 64-bit one. */
export type FloatBits = number | bigint;

/** The little-endian payload bytes of `bits`: 4 for a `number`, 8 for a `bigint`. */
export function payloadOf(...bits: FloatBits[]): number[] {
  return bits.flatMap((b) => {
    const n = typeof b === "number" ? 4 : 8;
    return Array.from({ length: n }, (_, k) => Number((BigInt(b) >> BigInt(8 * k)) & 0xffn));
  });
}

/** `fixlen_word` of a float element of the width `bits` has. */
function fixlenWord(bits: FloatBits): number {
  return typeof bits === "number" ? 4 * 8 + FixlenSubtype.Fp32 : 8 * 8 + FixlenSubtype.Fp64;
}

/** A scalar float field; `id` below 16 keeps the header one byte. */
export function scalarWire(id: number, bits: FloatBits): Uint8Array {
  return Uint8Array.from([id * 8 + WireType.Fixlen, fixlenWord(bits), ...payloadOf(bits)]);
}

/** A float array field of up to 16383 elements, all of the first one's width. */
export function arrayWire(id: number, bits: readonly FloatBits[]): Uint8Array {
  const n = bits.length;
  const count = n < 0x80 ? [n] : [(n & 0x7f) | 0x80, n >> 7];
  return Uint8Array.from([
    id * 8 + WireType.ArrayFixlen,
    ...count,
    fixlenWord(bits[0]!),
    ...payloadOf(...bits),
  ]);
}

/** A `Float32Array` / `Float64Array` whose elements have exactly these bits. */
export function floatsOf(bits: readonly number[]): Float32Array;
export function floatsOf(bits: readonly bigint[]): Float64Array;
export function floatsOf(bits: readonly FloatBits[]): Float32Array | Float64Array {
  if (typeof bits[0] === "bigint") {
    return new Float64Array(BigUint64Array.from(bits as bigint[]).buffer);
  }
  return new Float32Array(Uint32Array.from(bits as number[]).buffer);
}
