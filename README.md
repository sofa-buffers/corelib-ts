<p align="center"><img src="assets/sofabuffers_logo.png" alt="SofaBuffers" height="140"></p>

# SofaBuffers

<b>Structured Objects For Anyone</b><br>
<i>... so optimized, feels amazing.</i>

[Would you like to know more?](https://github.com/sofa-buffers)

## SofaBuffers TypeScript library

[![CI](https://github.com/sofa-buffers/corelib-ts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sofa-buffers/corelib-ts/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsofa-buffers%2Fcorelib-ts%2Fbadges%2Fcoverage.json)](https://github.com/sofa-buffers/corelib-ts/actions/workflows/ci.yml)
[![Branches](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fsofa-buffers%2Fcorelib-ts%2Fbadges%2Fbranches.json)](https://github.com/sofa-buffers/corelib-ts/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-API-blue)](https://sofa-buffers.github.io/corelib-ts/)

[GitHub repository](https://github.com/sofa-buffers/corelib-ts)

A **dependency-free**, **streaming** TypeScript implementation of the SofaBuffers (*Sofab*)
serialization format for Node.js, browsers, Electron, Deno and Bun. Messages of any size are
written and read through small buffers, and the bytes are identical to every other
SofaBuffers library.

It is the runtime for **generated code**: [`sofabgen`](https://github.com/sofa-buffers/generator) emits one class per
message that calls the primitives here. The wire format is specified in the [SofaBuffers documentation](https://github.com/sofa-buffers/documentation).

### Requirements

Node.js 20+, or a current browser, Electron, Deno or Bun. The code targets ES2020 and needs
`bigint`.

### Dependencies

None, only standard JavaScript and Web APIs.

### Feature flags

None. The full wire format is always included, and strings are always checked.

### Packaging

```bash
npm install @sofa-buffers/corelib
```

The package contains ESM, CommonJS, a browser global (`SofaBuffers`) and type declarations.

## Why this design

| Goal | How |
|------|-----|
| Runs everywhere | Plain TypeScript, no Node built-ins. |
| Streaming **out** | `OStream` writes into a small caller buffer and calls a `FlushSink` when it fills, so a message can exceed the buffer. |
| Streaming **in** | `IStream` takes chunks of any size; large payloads arrive in pieces. |
| No unnecessary copies | Payloads are passed on as a range of the chunk you fed. |
| No allocation on the hot path | The codec keeps fixed-size state; only a few view objects are created, see [Memory handling](#memory-handling). |
| Small footprint | No dependencies. |
| Type safety | One typed `write` method and one typed `Visitor` callback per field kind. |
| Full 64-bit range | Integers arrive as `number` when exact, otherwise as `bigint`, and always as two 32-bit halves as well. |
| Canonical output in one pass | `writeSequenceBeginLazy` holds a sequence header back until the sequence has content. |
| Reserve-offset | `new OStream(buf, offset)` leaves room at the front for a protocol header. |
| Replaceable array code | `setKernel` installs your own implementation of the bulk array writers, for example in WASM. None is included. |
| Cross-language compatibility | The shared conformance vectors run in the test suite. |

## Usage

Errors are thrown as `SofabError`; `SofabError.code` is the cause:

| Code | Meaning |
|---|---|
| `ARGUMENT` | a value, id or buffer that is not allowed, or a missing limit |
| `BUFFER_FULL` | the message does not fit a buffer without a sink |
| `INVALID_MSG` | malformed message, or a limit from the schema was exceeded |
| `INCOMPLETE` | `decode()` only: the bytes end inside a field |
| `LIMIT_EXCEEDED` | a configured limit was exceeded, see [Receiver limits](#receiver-limits) |

### Serialize

Into a buffer of your own, when the size is known:

```ts
import { OStream } from "@sofa-buffers/corelib";

const os = new OStream(new Uint8Array(MAX_SIZE));  // your buffer, sized from the schema
os.writeUnsigned(1, 42);
os.writeSigned(2, -7);
os.writeString(3, "hi");
const bytes = os.bytes();          // Uint8Array view of the finished message
```

Or into one that grows:

```ts
import { growingOStream } from "@sofa-buffers/corelib";

const os = growingOStream();   // the accumulator owns the buffer
os.writeUnsigned(1, 42);
os.writeSigned(2, -7);
os.writeString(3, "hi");
const bytes = os.bytes();          // the whole message; never throws BUFFER_FULL
```

What the encoder refuses with `ARGUMENT`, before it writes anything:

- an integer outside 64 bits, a fraction, `NaN` or an infinity in an integer field
- a string with an unpaired surrogate, or longer than the `maxlen` (UTF-8 bytes) of
  `writeString(id, text, maxlen)`
- an undefined type or a wrong float length in `writeFixlen(id, data, subtype)`

`NaN` is always written as `0x7FC00000` (`fp32`) or `0x7FF8000000000000` (`fp64`). Its sign
and payload are lost.

### Serialize stream

```ts
import { OStream, type FlushSink } from "@sofa-buffers/corelib";

const out: number[] = [];
const sink: FlushSink = (buf, start, end) => {         // or socket / file / stream
  for (let i = start; i < end; i++) out.push(buf[i]!);
};
const os = new OStream(new Uint8Array(16), 0, sink);   // tiny 16-byte buffer
for (let i = 0; i < 1000; i++) os.writeUnsigned(i, BigInt(i));
os.flush();                                            // push the tail
```

A sink may also *take* the buffer. It then installs a replacement with `setBuffer(buf,
offset)` before it returns; the offset given there reserves header room in the next flushed
unit.

### Nested sequences

Open a nested message with `writeSequenceBeginLazy`:

```ts
const os = growingOStream();
os.writeUnsigned(1, 42);
os.writeSequenceBeginLazy(2);   // a nested field...
os.writeSequenceEnd();          // ...that got no content: header and end both vanish
os.writeSequenceBeginLazy(3);
os.writeString(1, "hi");        // content — commits the held-back header first
os.writeSequenceEnd();
os.bytes();                     // 08 2a 1e 0a 12 68 69 07  (field 2 is not on the wire)
```

The closer depends on the position in the schema, not on the value:

| Position | Closer | A sequence without content |
|---|---|---|
| `struct` / `union` field, array field | `writeSequenceEnd()` | is not written |
| `struct`, `union` or array **inside** an array | `writeSequenceEndKeep()` | is written as an empty frame |

```ts
const os = growingOStream();
os.writeSequenceBeginLazy(4);   // the wrapper array
os.writeSequenceBeginLazy(0);   // element 0 — has content
os.writeUnsigned(0, 7);
os.writeSequenceEndKeep();
os.writeSequenceBeginLazy(1);   // element 1 — all-default, but still present
os.writeSequenceEndKeep();      // ...so its frame stays: the array has length 2
os.writeSequenceEnd();
os.bytes();                     // 26 06 00 07 07 0e 07 07
```

### Deserialize

Implement the `Visitor` methods you need; other fields are skipped.

```ts
import { decode, type Visitor } from "@sofa-buffers/corelib";

class My implements Visitor {
  a = 0;
  b = 0;
  unsigned(id: number, v: number | bigint) { if (id === 1) this.a = Number(v); }
  signed(id: number, v: number | bigint)   { if (id === 2) this.b = Number(v); }
  // fp32(), fp64(), string(), blob(), arrayBegin(), sequenceBegin(), ... as needed
}

decode(bytes, new My());
```

`decode()` throws `INCOMPLETE` if the bytes end inside a field. `tryDecode()` returns
`Complete` or `Incomplete` instead; other errors are thrown in both.

| `Visitor` method | Called |
|---|---|
| `fieldBegin(id, wire)` | for every field, before anything else |
| `fixlenBegin(id, subtype, total)` | at the length of a string, blob or float, before its payload |
| `arrayBegin(id, kind, count)` | at the element count of an array, before its elements |
| `arrayBulk(id, kind, count)` | for the destination array; return `null` to skip the array |
| `sequenceBegin(id, depth)`, `sequenceEnd(id, depth)` | around a nested message; return `false` from the first to skip it |

Array elements are only delivered through `arrayBulk`. Together with the destination, pass the
smallest and largest allowed value as 32-bit halves:

```ts
const big: number[] = [];
const v: Visitor = {
  arrayBulk: (id) =>
    id === 6 ? { values: big, minLo: 0, minHi: 0, maxLo: 0xffff, maxHi: 0 } : null,
};
```

| Destination | For |
|---|---|
| `values: number[]` | any integer array |
| `typed`: `Uint8Array` … `BigInt64Array`, `Float32Array`, `Float64Array` | arrays of exactly that width; the fastest |
| `longs: Long[]` | 64-bit integers without `bigint` |
| `bool` | boolean arrays, one byte per element; every value other than 0 becomes 1 |

All nested messages report to the same visitor. Use `id` and `depth` to tell them apart:

```ts
let inChild = false;
const v: Visitor = {
  sequenceBegin: (id, depth) => { if (id === 3 && depth === 1) inChild = true; },
  sequenceEnd:   (id, depth) => { if (id === 3 && depth === 1) inChild = false; },
  unsigned: (id, value) => { /* `inChild` says which scope this id belongs to */ },
};
```

### Deserialize stream

String and blob payloads arrive in pieces, each a range of the chunk you fed:

```ts
import { IStream, DecodeStatus, type FeedStatus, type Visitor } from "@sofa-buffers/corelib";

const visitor: Visitor = {
  blob(id, total, offset, src, start, end) {
    /* copy `src[start..end)` to `offset` of a `total`-byte destination of yours */
  },
};

const is = new IStream(visitor);
let status: FeedStatus = DecodeStatus.Complete;               // zero bytes end on a boundary
for await (const chunk of source) {
  status = is.feed(chunk);                        // any async byte source
}
if (status !== DecodeStatus.Complete) {
  // stream ended inside a field (INCOMPLETE) — wait for more bytes, or treat
  // the truncation as an error if this really was the end of input.
}
```

| Result of `feed` | Meaning |
|---|---|
| `Complete` | the bytes end at a field boundary |
| `Incomplete` | the bytes end inside a field or an open sequence; feed more, or treat it as truncation at the end of input |
| throws `SofabError` | the message was refused; every further `feed` throws the same error |

There is no finish step; feed an empty chunk to ask again.

```ts
import { SofabError, SofabErrorCode } from "@sofa-buffers/corelib";

const is = new IStream(visitor);
try {
  for await (const chunk of source) is.feed(chunk);
} catch (e) {
  if ((e as SofabError).code !== SofabErrorCode.InvalidMsg) throw e;
  // the message is malformed
}
```

### 64-bit values without `bigint`

`Long` holds a 64-bit value as two 32-bit halves, `low` and `high`. The bytes are the same.

```ts
import { Long, growingOStream } from "@sofa-buffers/corelib";

const os = growingOStream();
os.writeUnsignedLong(1, Long.fromValue(2n ** 63n));         // scalar
os.writeSignedLong(2, Long.fromValue(-(2n ** 62n)));
os.writeUnsignedArrayLong(3, [1n, 2n].map(Long.fromValue)); // array
```

Every integer callback also receives the two halves:

```ts
import { ArrayKind, decode, Long, type Visitor } from "@sofa-buffers/corelib";

const longs: Long[] = [];
const v: Visitor = {
  unsigned(id, value, lo, hi) { const x = Long.fromBits(lo, hi); },
  signed(id, value, lo, hi)   { /* lo/hi are the decoded two's-complement halves */ },
  // One call per array, not per element: the decoder fills `longs` itself. A
  // destination has to match the element kind, so decline the ones it does not:
  // `null` costs nothing but the call.
  arrayBulk: (id, kind) =>
    kind === ArrayKind.Unsigned
      ? { longs, minLo: 0, minHi: 0, maxLo: 0xffffffff, maxHi: 0xffffffff }
      : null,
};
decode(bytes, v);
```

### Code generator

`sofabgen --lang typescript` emits one class per message. A hand-written stand-in:

```ts
import {
  OStream,
  growingOStream,
  IStream,
  DecodeStatus,
  decode,
  type FeedStatus,
  type FlushSink,
  type Visitor,
} from "@sofa-buffers/corelib";

// generated by: sofabgen --lang typescript
class Point {
  x = 0;
  y = 0;

  serialize(os: OStream): void {
    os.writeSigned(1, this.x);
    os.writeSigned(2, this.y);
  }

  static decode(bytes: Uint8Array): Point {
    return _decodeIntoPoint(bytes, new Point());
  }

  static decoder(): PointDecoder {
    return new PointDecoder();
  }
}

function _decodeIntoPoint(bytes: Uint8Array, o: Point): Point {
  decode(bytes, new PointVisitor(o));
  return o;
}

// fills a Point from the decoded fields
class PointVisitor implements Visitor {
  private readonly out: Point;
  constructor(out: Point) { this.out = out; }

  signed(id: number, v: number | bigint): void {
    if (id === 1) this.out.x = Number(v);
    else if (id === 2) this.out.y = Number(v);
    // other fields are skipped
  }
}

// returned by Point.decoder()
class PointDecoder {
  readonly message = new Point();
  private readonly is = new IStream(new PointVisitor(this.message));

  feed(chunk: Uint8Array): FeedStatus { return this.is.feed(chunk); }
}

const p = new Point(); p.x = 3; p.y = 4;

// one-shot: encode into memory, decode a whole buffer
const os = growingOStream(); p.serialize(os);
const wire = os.bytes().slice();
const got = Point.decode(wire);            // got.x === 3, got.y === 4

// streaming out: through a 4-byte buffer with a sink
const parts: Uint8Array[] = [];
const sink: FlushSink = (buf, start, end) => { parts.push(buf.slice(start, end)); };
const so = new OStream(new Uint8Array(4), 0, sink);
p.serialize(so); so.flush();               // the same bytes, in pieces

// streaming in: chunks of any size
const dec = Point.decoder();
let st: FeedStatus = DecodeStatus.Complete;
for (const part of parts) st = dec.feed(part);

const streamed = st === DecodeStatus.Complete ? dec.message : null;
```

## Memory handling

| Buffer | Owner | Must stay valid |
|---|---|---|
| Output buffer | caller | until the message is read or flushed |
| Range handed to a `FlushSink` | caller | until the sink returns; copy it, or take the buffer |
| `bytes()` | a view of the output buffer | until the next write; use `.slice()` to keep it |
| Input chunk | caller | during the `feed` or `decode` call |
| `string` / `blob` range in a callback | caller (a range of the input chunk) | until the callback returns; copy what you keep |
| Destination from `arrayBulk` | caller | until the array is complete |

- **Output buffer.** The library never allocates or grows it. Without a sink, a full buffer
  throws `BUFFER_FULL`. A sink only ever receives memory inside the installed buffer. With a
  sink, `bytes()` is only the part not flushed yet.
- **`growingOStream(initialCapacity?)`** brings its own buffer and enlarges it as needed.
  `bytes()` is the whole message, and `reset()` keeps the buffer. Small buffers share one
  block of memory, which a kept `bytes()` view keeps alive.
- **Offset.** It applies to one installation. After a flush without `setBuffer`, writing
  resumes at offset 0 of the same buffer.
- **`MIN_OUTPUT_BUFFER` is `1`.** It applies to `buf.length - offset` of a buffer installed
  with a sink; a smaller one is refused with `ARGUMENT` at the constructor or `setBuffer`.
  Without a sink there is no minimum.
- **Strings** arrive as raw bytes. `decodeUtf8` checks them and builds the string. With your
  own `TextDecoder`, set `fatal: true`.
- **No wire value decides an allocation in the codec.** It allocates in the constructors only,
  apart from the views below, and there is no library-owned buffer for a field cut by a chunk
  boundary. `decode()` and `tryDecode()` reuse one decoder.

JavaScript needs a view object for some copies. Each points into memory you own:

| View of | When |
|---|---|
| output buffer | once per float array from 64 `fp32` or 16 `fp64` elements; once per installed buffer that gets many shorter ones; for a block with a `NaN` |
| float array to encode | once per `Float32Array` from 17 or `Float64Array` from 16 elements; once per `Float32Array` that does not fit the buffer |
| 64-bit array, to encode or as destination | once per array |
| string or blob payload to encode | once per piece, if it does not fit the buffer |
| input chunk and float destination | once each per run of 30 `fp32` or 14 `fp64` elements in one chunk |

### Helpers for generated code

These allocate on behalf of generated code. The codec itself never uses them.

| Symbol | Purpose |
|---|---|
| `PayloadAcc` | join a `string` / `blob` payload that arrives in pieces: `take` into new memory, `takeInto` into yours, `release` to drop an unfinished one |
| `StringSeq`, `BlobSeq` | collect an array of strings or blobs |
| `ElementSeq`, `FramedSeq` | the same for other elements; `FramedSeq` creates a new object per element |
| `reuse()`, `end()` of these four | decode into the array of an earlier message. **Objects and buffers from that message are overwritten.** |
| `reuseU8` … `reuseFp64` | reuse a typed array if its length fits, otherwise create one. Its old content stays until it is overwritten. |
| `VisitorCache` | keep one visitor per destination object. Do not decode twice into the same one at the same time. |
| `elementsEqual`, `longElementsEqual` | compare two arrays element by element |
| `floatArrayBitsEqual`, `fp32ArrayBitsEqual`, `fp64ArrayBitsEqual` | compare two float arrays bit by bit: `-0` differs from `0`, and a `NaN` equals only the same `NaN` |
| `decodeUtf8` | check UTF-8 bytes and build the string |

### Receiver limits

The library has no built-in limits. Compare `count` in `arrayBegin` and `total` in
`fixlenBegin`, before you allocate, and throw a `SofabError`. The collectors take both limits
as arguments; `UNBOUNDED` means that the schema has none:

```ts
//              out, acc,          count, maxlen, name,   receiverCap, receiverElemMax
new StringSeq(  out, new PayloadAcc(), UNBOUNDED, UNBOUNDED, "tags", 65_536, 1 << 20);
new BlobSeq(    out, new PayloadAcc(), 8,         4096,      "parts", 65_536, 1 << 20);
new ElementSeq( out, defaultElem,      UNBOUNDED, "rows",   65_536);
//              out, make,             count,     name,     receiverCap
new FramedSeq(  out, () => new Elem(), 8,         "codes",  65_536);
```

| Limit | Exceeding it |
|---|---|
| `count`, `maxlen` from the schema | `INVALID_MSG` |
| `receiverCap`, `receiverElemMax`: the configured limit, used if the schema has none | `LIMIT_EXCEEDED` |

A configured limit that is needed but negative, `NaN` or infinite is refused with `ARGUMENT`.

## Build & test

```bash
npm ci
npm run typecheck
npm test               # all tests
npm run coverage
npm run build          # ESM, CommonJS, browser bundle and types, in dist/
npm run smoke          # quick test of the built package
```

The tests include the shared conformance vectors from `assets/`, copied from
`corelib-c-cpp`; a daily job checks that the copy is current. CI runs on Node 20, 22, 24, 26
and the newest release, and tests the built package on Node, Deno and Bun.

## Benchmarks

```bash
npm run perf              # CPU time per operation
npm run bench             # throughput in MB/s
npm run bench:callgrind   # instructions per operation (needs valgrind)
```

Workloads and output format are the same for every SofaBuffers library ([BENCH_SPEC](https://github.com/sofa-buffers/documentation/blob/main/BENCH_SPEC.md)). The
instruction counts do not depend on the machine's speed; the other two do.
The `blob 1MB` rows mostly measure memory bandwidth. Compare them with each other only.

Results for all languages are in the [arena](https://github.com/sofa-buffers/arena).
