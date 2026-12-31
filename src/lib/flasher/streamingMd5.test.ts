// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { StreamingMd5 } from "./streamingMd5";

function hashNode(data: Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
}

function hashStreaming(data: Uint8Array, chunkSizes: readonly number[]): string {
  const md5 = new StreamingMd5();
  for (let offset = 0, idx = 0; offset < data.byteLength; idx += 1) {
    const end = Math.min(offset + chunkSizes[idx % chunkSizes.length], data.byteLength);
    md5.update(data.subarray(offset, end));
    offset = end;
  }
  return md5.digestHex();
}

function makePattern(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = (i * 131 + (i >> 3) + 17) & 0xff;
  }
  return out;
}

describe("StreamingMd5", () => {
  it("matches RFC 1321 standard test vectors", () => {
    const encoder = new TextEncoder();
    const vectors: ReadonlyArray<readonly [string, string]> = [
      ["", "d41d8cd98f00b204e9800998ecf8427e"],
      ["a", "0cc175b9c0f1b6a831c399e269772661"],
      ["abc", "900150983cd24fb0d6963f7d28e17f72"],
      ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
      ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
      ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", "d174ab98d277d9f5a5611c2c9f419d9f"],
      ["1234567890".repeat(8), "57edf4a22be3c955ac49da2e2107b67a"],
    ];
    for (const [input, expected] of vectors) {
      const bytes = encoder.encode(input);
      const md5 = new StreamingMd5();
      md5.update(bytes);
      const digest = md5.digestHex();
      assert.equal(digest, expected);
      assert.equal(digest, hashNode(bytes));
    }
  });

  it("matches node crypto across 55, 56, 63, 64, and 65 byte block boundaries", () => {
    const lengths = [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129];
    const splits: ReadonlyArray<readonly number[]> = [[1], [7, 13, 3], [32], [64], [256]];

    for (const length of lengths) {
      const data = makePattern(length);
      const expected = hashNode(data);
      for (const split of splits) {
        assert.equal(hashStreaming(data, split), expected);
      }
    }
  });

  it("matches node crypto across 256 KiB multi-chunk streaming splits", () => {
    const payload = makePattern(256 * 1024);
    const expected = hashNode(payload);
    const splitPlans: ReadonlyArray<readonly number[]> = [
      [64], [63, 65, 1, 127, 129], [4096], [16384, 511, 8193, 64, 17], [65536],
    ];
    for (const plan of splitPlans) {
      assert.equal(hashStreaming(payload, plan), expected);
    }
    const withEmptyChunks = new StreamingMd5();
    const empty = new Uint8Array(0);
    for (const p of [empty, payload.subarray(0, 131071), empty, payload.subarray(131071), empty]) {
      withEmptyChunks.update(p);
    }
    assert.equal(withEmptyChunks.digestHex(), expected);
  });

  it("returns the same digest idempotently on repeated digestHex calls", () => {
    const emptyMd5 = new StreamingMd5();
    assert.equal(emptyMd5.digestHex(), "d41d8cd98f00b204e9800998ecf8427e");
    assert.equal(emptyMd5.digestHex(), "d41d8cd98f00b204e9800998ecf8427e");
    const boundaryData = makePattern(56);
    const expected = hashNode(boundaryData);
    const md5 = new StreamingMd5();
    md5.update(boundaryData);
    assert.equal(md5.digestHex(), expected);
    assert.equal(md5.digestHex(), expected);
  });

  it("throws on update after digestHex and preserves the finalized digest", () => {
    const emptyMd5 = new StreamingMd5();
    const emptyDigest = emptyMd5.digestHex();
    assert.throws(() => emptyMd5.update(new Uint8Array([1, 2, 3])), /already been finalized/);
    assert.equal(emptyMd5.digestHex(), emptyDigest);
    const payload = new TextEncoder().encode("message digest");
    const expected = hashNode(payload);
    const md5 = new StreamingMd5();
    md5.update(payload);
    assert.equal(md5.digestHex(), expected);
    assert.throws(() => md5.update(new Uint8Array([42])), /already been finalized/);
    assert.throws(() => md5.update(new Uint8Array(0)), /already been finalized/);
    assert.equal(md5.digestHex(), expected);
  });
});
