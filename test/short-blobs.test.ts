/** Blob copies on both sides of `WRITE_LOOP_MAX` and `READ_LOOP_MAX`. */
import { describe, expect, it } from "vitest";
import { OStream, PayloadAcc } from "../src/index.js";

const payload = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => 255 - i);

describe("short blobs", () => {
  for (const n of [0, 1, 4, 7, 8, 9, 31, 32, 33, 64]) {
    it(`writeBlob of ${n} bytes is the same in one piece, exactly sized and through a sink`, () => {
      const out: number[] = [];
      const slow = new OStream(new Uint8Array(1), 0, (b, s, e) => {
        for (let i = s; i < e; i++) out.push(b[i]!);
      });
      slow.writeBlob(3, payload(n));
      slow.flush();
      expect(out.slice(out.length - n)).toEqual([...payload(n)]);
      for (const room of [out.length, 128]) {
        const os = new OStream(new Uint8Array(room));
        os.writeBlob(3, payload(n));
        expect([...os.bytes()]).toEqual(out);
      }
      if (n > 0) {
        const short = new OStream(new Uint8Array(out.length - 1));
        expect(() => short.writeBlob(3, payload(n))).toThrow();
      }
    });
    it(`takeInto joins ${n} bytes split at every offset`, () => {
      const src = new Uint8Array(n + 4).fill(7);
      src.set(payload(n), 2);
      for (let cut = 0; cut <= n; cut++) {
        const acc = new PayloadAcc();
        const dst = new Uint8Array(n);
        let got = acc.takeInto(dst, n, 0, src, 2, 2 + cut);
        if (cut < n && cut > 0) got = acc.takeInto(dst, n, cut, src, 2 + cut, 2 + n);
        else if (cut === 0 && n > 0) got = acc.takeInto(dst, n, 0, src, 2, 2 + n);
        expect(got).toBe(dst);
        expect([...dst]).toEqual([...payload(n)]);
      }
    });
  }
});
