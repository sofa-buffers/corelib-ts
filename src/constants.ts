/**
 * Wire-format constants for SofaBuffers.
 *
 * The format is specified, language-neutrally, in the
 * {@link https://github.com/sofa-buffers/documentation | SofaBuffers documentation}.
 * Every field on the wire begins with a varint header `(id << 3) | wireType`,
 * so the wire type lives in the low three bits and the field id in the rest.
 */

/**
 * The SofaBuffers API version this library implements. The generator and other
 * tooling read it to verify compatibility. Bumped only on a breaking API change.
 */
export const API_VERSION = 1;

/** The three low bits of a field header: what kind of field follows. */
export const WireType = {
  /** Unsigned varint scalar. */
  Unsigned: 0,
  /** Signed varint scalar (zig-zag encoded). */
  Signed: 1,
  /** Fixed-length value: fp32, fp64, string or blob (see {@link FixlenSubtype}). */
  Fixlen: 2,
  /** Array of unsigned varints. */
  ArrayUnsigned: 3,
  /** Array of signed (zig-zag) varints. */
  ArraySigned: 4,
  /** Array of fixed-length values (fp32 / fp64 only). */
  ArrayFixlen: 5,
  /** Opens a nested sequence (new id scope). */
  SequenceStart: 6,
  /** Closes the current sequence. Encoded as the single byte `0x07`. */
  SequenceEnd: 7,
} as const;
/** A field's wire type: one of the {@link WireType} values. */
export type WireType = (typeof WireType)[keyof typeof WireType];

/** The three low bits of a fixlen length header: which fixed-length type. */
export const FixlenSubtype = {
  /** IEEE-754 32-bit float, little-endian. */
  Fp32: 0,
  /** IEEE-754 64-bit double, little-endian. */
  Fp64: 1,
  /** UTF-8 string (no null terminator). */
  String: 2,
  /** Arbitrary binary data. */
  Blob: 3,
} as const;
/** A fixed-length value's type: one of the {@link FixlenSubtype} values. */
export type FixlenSubtype = (typeof FixlenSubtype)[keyof typeof FixlenSubtype];

/** Which element kind an array field carries (reported to {@link Visitor.arrayBegin}). */
export const ArrayKind = {
  /** Unsigned-integer elements. */
  Unsigned: 0,
  /** Signed-integer (zig-zag) elements. */
  Signed: 1,
  /** IEEE-754 32-bit float elements. */
  Fp32: 2,
  /** IEEE-754 64-bit double elements. */
  Fp64: 3,
} as const;
/** An array field's element kind: one of the {@link ArrayKind} values. */
export type ArrayKind = (typeof ArrayKind)[keyof typeof ArrayKind];

/**
 * Which destination field an {@link ArrayTarget} sets — stated by the caller, so
 * the decoder does not have to work it out again for every array of every message.
 *
 * **It is an assertion, not a hint.** A target that states its mode is taken at its
 * word: the decoder stops looking at the other destination fields, stops checking
 * that exactly one of them is set, and stops re-reading whether the stated bound is
 * four well-formed halves or whether a typed destination's width covers it. What it
 * still does, every time, is the one thing that changes per message — compare the
 * destination's length against the element count — because that is the only check
 * that is about *this* array rather than about the schema.
 *
 * So a wrong mode is a caller mistake of the same severity as a wrong bound, and it
 * fails the same way: the decoder fills the destination the mode names, with the
 * bound the target states, and a mode that does not match the object either refuses
 * a legal message or writes into the wrong field. Generated code derives both from
 * the same schema field and cannot disagree with itself; a hand-written visitor that
 * is not sure should simply **leave it out**, which is every target that exists today
 * and which keeps the full per-array validation (§6.3).
 *
 * The members name *fields*, not fill strategies: the decoder still picks the 32-bit
 * drain over the wide one from the bound it was given, and the halves-filled 64-bit
 * store from the destination's own element width. Those two are a compare each; the
 * work this saves is the search for the field in the first place.
 */
export const BulkMode = {
  /** {@link IntegerArrayTarget.values} — a plain array, number-first. */
  Values: 0,
  /** {@link IntegerArrayTarget.typed} — an exact-width typed array. */
  Typed: 1,
  /** {@link IntegerArrayTarget.longs} — a plain array of {@link Long}. */
  Longs: 2,
  /** {@link IntegerArrayTarget.lo} and `hi` — the raw halves, nothing joined. */
  Halves: 3,
  /** {@link BoolArrayTarget.bool} — one normalized byte per element. */
  Bool: 4,
  /** {@link FloatArrayTarget.f32} — fp32 values. */
  F32: 5,
  /** {@link FloatArrayTarget.f64} — fp64 values. */
  F64: 6,
} as const;
/** The destination an array target names: one of the {@link BulkMode} values. */
export type BulkMode = (typeof BulkMode)[keyof typeof BulkMode];

/** Largest permitted field id and fixlen length / array count: `INT32_MAX`. */
export const ID_MAX = 0x7fff_ffff;
/** Largest permitted fixlen byte length: `INT32_MAX`. */
export const FIXLEN_MAX = 0x7fff_ffff;
/** Largest permitted array element count: `INT32_MAX`. */
export const ARRAY_MAX = 0x7fff_ffff;

/** Largest unsigned 64-bit value (`2^64 - 1`). */
export const U64_MAX = 0xffff_ffff_ffff_ffffn;
/** Smallest signed 64-bit value (`-2^63`). */
export const I64_MIN = -0x8000_0000_0000_0000n;
/** Largest signed 64-bit value (`2^63 - 1`). */
export const I64_MAX = 0x7fff_ffff_ffff_ffffn;

/** A varint encodes at most this many bytes for a 64-bit value. */
export const VARINT_MAX_BYTES = 10;

/**
 * The smallest output buffer this port accepts **for streaming** (CORELIB_PLAN
 * §5.1, normative): the number a caller sizes a streaming buffer from.
 *
 * `1`, because the encoder splits every *atomic unit* — a field header varint, a
 * fixlen word, an element count, a scalar or array element varint, an `fp32` /
 * `fp64` element — across a flush, so no write needs contiguous room and the
 * bytes produced are identical at any buffer size. (A port that required atomic
 * units to land contiguously would declare the largest run it reserves instead;
 * §5.1 caps any declaration at `20`.)
 *
 * It binds a buffer installed **with** a flush sink, at construction and at
 * every mid-stream `OStream.setBuffer`: such a buffer must satisfy
 * `buffer.length - offset >= MIN_OUTPUT_BUFFER` and is rejected right there
 * with `SofabErrorCode.Argument`, never partway through a message.
 *
 * A buffer installed **without** a sink is subject to no minimum: no flush can
 * occur, so nothing can be split, and the buffer either holds the whole message
 * or reports `SofabErrorCode.BufferFull`. That is the one-shot `MAX_SIZE` case
 * and it stays exact — a two-byte message encodes into a two-byte buffer.
 */
export const MIN_OUTPUT_BUFFER = 1;

/**
 * Elements an `fp32` array needs before the encoder takes one `DataView` over the
 * output buffer for the whole run (CORELIB_PLAN §6.6.2 allows the handle; arithmetic
 * decides when to take it).
 *
 * On Node 24, building the handle costs ~129 ns and it saves ~1.9 ns per `fp32`
 * (4.11 → 2.23 ns), so it breaks even around 68 elements. Below the threshold the
 * shared scratch word wins and no handle is built at all, which is why a message with
 * one float, or a two-element array, allocates nothing.
 *
 * @internal
 */
export const FP32_HANDLE_MIN = 64;

/**
 * Elements a `Float32Array` needs before the encoder copies it as a block, through one
 * `Uint8Array` over it. The copy pays for its handle far below
 * {@link FP32_HANDLE_MIN}: a run of 32 costs 1452 instructions with it and 2334
 * without (Callgrind, Node 24). The bound is the first length past 64 bytes, because
 * V8 keeps a typed array of up to 64 bytes inside its own object, and reading its
 * `buffer` would move it out.
 *
 * @internal
 */
export const FP32_COPY_MIN = 17;

/**
 * The `fp64` twin of {@link FP32_HANDLE_MIN} and of {@link FP32_COPY_MIN}. A double
 * saves far more per element, ~7.3 ns (10.48 → 3.20), so the handle breaks even
 * around 18.
 *
 * @internal
 */
export const FP64_HANDLE_MIN = 16;

/**
 * Float arrays below this many elements are written through the encoder's own
 * `DataView` over its output buffer, once that exists: 1.6 ns per element, against
 * ~80 ns for a block copy, most of it for the copy's own handle (Node 24).
 *
 * @internal
 */
export const FLOAT_VIEW_MAX = 40;

/**
 * Elements an encoder writes into one buffer before it builds that `DataView`. The view
 * costs ~129 ns and saves ~1 ns per `fp32` element and about twice that per `fp64`
 * element, which therefore counts as two.
 *
 * @internal
 */
export const FLOAT_VIEW_COST = 128;

/**
 * Elements a run of `fp32` elements inside one fed chunk needs before the decoder
 * copies it into the destination as a block. The copy takes two `Uint8Array` handles,
 * one over the chunk and one over the destination, and then costs next to nothing per
 * element; the element loop takes no handle and about 3 ns per element. A whole decode
 * is even at about 30 elements (Node 24).
 *
 * @internal
 */
export const FP32_READ_COPY_MIN = 30;

/**
 * The `fp64` twin of {@link FP32_READ_COPY_MIN}; its element loop takes twice as long. Both
 * bounds are past the 64 bytes described at {@link FP32_COPY_MIN}.
 *
 * @internal
 */
export const FP64_READ_COPY_MIN = 14;

/**
 * Maximum nested-sequence depth (§4.9 / §6.2). An encoder must not open more
 * than this many nested sequences, and a decoder must reject a message that
 * nests deeper with an `InvalidMessage` error rather than risk unbounded
 * recursion / stack growth.
 */
export const MAX_DEPTH = 255;

/**
 * The terminal outcome of a decode (MESSAGE_SPEC §7), reported identically for
 * one-shot and streaming decode with **no** finish / finalize / end promotion
 * step:
 *
 * - `Complete` — the bytes ended exactly at a field boundary: a valid message.
 * - `Incomplete` — the bytes ended *inside* a field (an unterminated varint, a
 *   payload shorter than its declared length, an array that runs off the end, or
 *   a nested sequence never closed). **Not an error** — more bytes could
 *   complete it, and the caller owns end-of-input.
 * - `Invalid` — the bytes are malformed regardless of what follows. **Terminal**
 *   (CORELIB_PLAN §5.2): no later bytes can undo it.
 *
 * **Each of the three leaves by exactly one channel.** {@link IStream.feed}
 * *returns* `Complete` or `Incomplete` — that is the {@link FeedStatus} pair, and
 * the caller needs no end step (CORELIB_PLAN §6). `Invalid` is never returned by
 * anything: it is the name of the outcome the throw carries, a {@link SofabError}
 * whose `code` is {@link SofabErrorCode.InvalidMsg}, and the verdict latches, so
 * every further `feed` re-throws without consuming input. There is no accessor
 * that re-reports any of the three, because a fact with two ways to learn it is a
 * fact that can be learned two different ways.
 *
 * The one-shot {@link decode} — the same stream, fed once — signals `Incomplete`
 * and `Invalid` by throwing a {@link SofabError} whose `code` is
 * {@link SofabErrorCode.Incomplete} or {@link SofabErrorCode.InvalidMsg}, and
 * `Complete` by returning normally.
 */
export const DecodeStatus = {
  /** The bytes ended exactly at a field boundary — a valid message. */
  Complete: "COMPLETE",
  /** The bytes ended inside a field; more bytes could complete it (not an error). */
  Incomplete: "INCOMPLETE",
  /** The bytes are malformed regardless of what follows. */
  Invalid: "INVALID",
} as const;
/** A decode's terminal outcome: one of the {@link DecodeStatus} values. */
export type DecodeStatus = (typeof DecodeStatus)[keyof typeof DecodeStatus];

/**
 * The two outcomes {@link IStream.feed} can *return* — `Complete` and
 * `Incomplete`, the ones that leave a stream usable.
 *
 * `Invalid` is missing on purpose, and the type is the statement: this port puts
 * a refusal on the error channel (CORELIB_PLAN §6.3's second option), so a
 * malformed message throws rather than returning, and a caller switching on the
 * return value has no unreachable arm to write. The refusal is not lost by being
 * absent here — it arrives as a {@link SofabError} whose `code` says which
 * refusal it was, which is more than the outcome triple can express: a
 * `LimitExceeded` rejection has no value among the three at all.
 */
export type FeedStatus = typeof DecodeStatus.Complete | typeof DecodeStatus.Incomplete;

/**
 * Longest payload written element by element. Above it, the copy costs more than the
 * call into `TypedArray.prototype.set`.
 */
export const WRITE_LOOP_MAX = 8;

/**
 * The same limit for a piece read out of the input. Higher than {@link WRITE_LOOP_MAX},
 * because `set` needs a `subarray` there, and that view is most of the cost.
 */
export const READ_LOOP_MAX = 32;
