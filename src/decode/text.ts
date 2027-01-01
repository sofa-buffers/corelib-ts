/**
 * Decode-side text helper — the read-path twin of {@link "../encode/fixlen"}.
 *
 * Two things make a short string expensive to decode, and this avoids both.
 *
 * `TextDecoder.decode` needs a `Uint8Array` covering exactly the payload, so the
 * decoder has to build a `subarray` per string; on Node 24 that view alone costs
 * about a third of the whole read (~500 Ir/op for a 13-byte field). And the
 * decode itself is a WHATWG entry point whose per-call setup dwarfs the payload
 * at these sizes.
 *
 * The obvious fix — walk the bytes in JS and append with `+=`, the way
 * protobufjs does — trades one problem for another: the repeated concatenation
 * builds a **rope**, and the rope is flattened later, by the first consumer that
 * walks it. In a decode-then-encode round trip that consumer is the encoder's own
 * `utf8Length` / `utf8Write` pass, so the cost does not disappear, it moves out
 * of the decode where it is easy to miss. Measured on a 13-byte ASCII field
 * (decode plus one charCodeAt walk): TextDecoder 2006 Ir/op, rope 2095 — the
 * rope form looks 40 percent cheaper if only the decode is measured, and is
 * *worse* once the string is used.
 *
 * So an all-ASCII payload short enough to name its length is built with a
 * SINGLE `String.fromCharCode` call, which returns a flat string with no rope to
 * pay for afterwards: 858 Ir/op on the same measurement, less than half of
 * either alternative. Everything else — non-ASCII, or longer than
 * {@link FLAT_MAX} — goes to the fatal {@link TextDecoder} exactly as before.
 *
 * This stays **strict** (MESSAGE_SPEC section 8): the fast path is gated on every
 * byte being below 0x80, and each such byte is a well-formed single-byte UTF-8
 * sequence, so an all-ASCII run has nothing to reject. Any payload with a high
 * bit set is handed to the platform decoder whole and gets exactly the
 * validation it always got — the fast path can never accept bytes the platform
 * would refuse.
 *
 * {@link decodeUtf8} is **public** because the code that needs it is not in this
 * library. The decoder reports raw, unvalidated payload pieces (§6.4.5 puts the
 * UTF-8 check where a string is *materialized*, and a piece may end mid-code-point),
 * so materialization — and therefore the check — belongs to whoever wants the
 * value. Generated code is that whoever, and without an exported entry point every
 * generated package builds a plain fatal `TextDecoder` of its own and pays the full
 * 2006 Ir/op per short string instead of 858.
 *
 * It is **static helper layer**, not codec (§6.6.1): it allocates the string it
 * returns, and no codec path calls it.
 */

import { invalidMsgError } from "../errors.js";

const _utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Longest payload the flat fast path covers. Past this the per-call argument
 * list stops paying for itself against the platform decoder's vectorised scan,
 * and a chunked build would reintroduce the rope the fast path exists to avoid.
 */
const FLAT_MAX = 16;

/**
 * Longest payload, in bytes, that {@link decodeShort} walks in JS. Short text with an
 * umlaut or an accent is common, and the platform decoder's per-call setup is most of
 * what such a string costs.
 */
const SHORT_MAX = 32;

/**
 * One code-unit array per length, so `fromCharCode.apply` gets its exact argument list
 * without an allocation per string. Filled and consumed within one call.
 */
const UNITS: readonly number[][] = Array.from({ length: SHORT_MAX + 1 }, (_, n) =>
  new Array<number>(n).fill(0),
);

/**
 * Decode a short payload of 1- to 3-byte sequences into a flat string, or return
 * `null` to leave it to the platform decoder.
 *
 * `null` is the answer to **everything** not proven well-formed here — a stray or
 * missing continuation byte, an overlong form, a surrogate, a 4-byte sequence, a
 * truncated tail — so the platform decoder stays the only place that refuses bytes.
 * A pure-ASCII payload past {@link FLAT_MAX} goes there too: it is faster at those.
 */
function decodeShort(buf: Uint8Array, start: number, end: number): string | null {
  const t = UNITS[SHORT_MAX]!;
  let i = start;
  let k = 0;
  while (i < end) {
    const c = buf[i]!;
    if (c < 0x80) {
      t[k++] = c;
      i++;
      continue;
    }
    // 0x80..0xc1 never leads a well-formed sequence; 0xf0 and up leads 4 bytes or none.
    if (c < 0xc2 || c > 0xef || i + 1 >= end) return null;
    const c1 = buf[i + 1]!;
    if ((c1 & 0xc0) !== 0x80) return null;
    if (c < 0xe0) {
      t[k++] = ((c & 0x1f) << 6) | (c1 & 0x3f);
      i += 2;
      continue;
    }
    if (i + 2 >= end) return null;
    const c2 = buf[i + 2]!;
    if ((c2 & 0xc0) !== 0x80) return null;
    const u = ((c & 0x0f) << 12) | ((c1 & 0x3f) << 6) | (c2 & 0x3f);
    // Overlong below U+0800; U+D800..U+DFFF are surrogates.
    if (u < 0x800 || (u >= 0xd800 && u <= 0xdfff)) return null;
    // The platform decoder drops a leading BOM; leave that decision to it.
    if (u === 0xfeff && i === start) return null;
    t[k++] = u;
    i += 3;
  }
  if (k === end - start) return null;
  const units = UNITS[k]!;
  for (let j = 0; j < k; j++) units[j] = t[j]!;
  return String.fromCharCode.apply(null, units);
}

/**
 * Decode `buf[start..end)` as strict UTF-8 — the whole of `buf` when the range
 * is omitted, which is the shape a reassembled payload (see {@link PayloadAcc})
 * arrives in.
 *
 * Malformed bytes throw a {@link SofabError} (`INVALID_MSG`), never the fatal
 * {@link TextDecoder}'s bare `TypeError`. The mapping belongs here rather than at
 * each call site: invalid UTF-8 is an invalid *message* (MESSAGE_SPEC §8,
 * CORELIB_PLAN §6.4), so it has to reach a caller as the same `INVALID` verdict
 * as every other malformation — through the one `catch (e) { if (e instanceof
 * SofabError) … }` a consumer writes — and a platform exception escaping that
 * clause is precisely the bug this closes.
 *
 * A zero-length payload is the empty string, decoded without touching the
 * platform decoder.
 */
export function decodeUtf8(buf: Uint8Array, start = 0, end = buf.length): string {
  const n = end - start;
  if (n <= 0) return "";
  if (n <= FLAT_MAX) {
    // ASCII gate: one pass, no allocation, and it settles validity for the whole
    // payload before a single character is built.
    let ascii = true;
    for (let k = start; k < end; k++) {
      if (buf[k]! & 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      switch (n) {
      case 1: return String.fromCharCode(buf[start]!);
      case 2: return String.fromCharCode(buf[start]!, buf[start + 1]!);
      case 3: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!);
      case 4: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!);
      case 5: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!);
      case 6: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!);
      case 7: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!);
      case 8: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!);
      case 9: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!);
      case 10: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!);
      case 11: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!, buf[start + 10]!);
      case 12: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!, buf[start + 10]!, buf[start + 11]!);
      case 13: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!, buf[start + 10]!, buf[start + 11]!, buf[start + 12]!);
      case 14: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!, buf[start + 10]!, buf[start + 11]!, buf[start + 12]!, buf[start + 13]!);
      case 15: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!, buf[start + 10]!, buf[start + 11]!, buf[start + 12]!, buf[start + 13]!, buf[start + 14]!);
      case 16: return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!, buf[start + 4]!, buf[start + 5]!, buf[start + 6]!, buf[start + 7]!, buf[start + 8]!, buf[start + 9]!, buf[start + 10]!, buf[start + 11]!, buf[start + 12]!, buf[start + 13]!, buf[start + 14]!, buf[start + 15]!);
      }
    }
  }
  if (n <= SHORT_MAX) {
    const s = decodeShort(buf, start, end);
    if (s !== null) return s;
  }
  try {
    return _utf8.decode(buf.subarray(start, end));
  } catch {
    throw invalidMsgError("invalid UTF-8 in string");
  }
}
