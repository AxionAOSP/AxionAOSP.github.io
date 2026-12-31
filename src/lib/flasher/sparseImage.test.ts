// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SPARSE_HEADER_MAGIC, isSparseImage, parseSparseHeader, splitSparseImage,
} from "./sparseImage";
import type { SparseHeader } from "./types";

type ByteBuf = Uint8Array<ArrayBuffer>;

const CHUNK = { raw: 0xcac1, fill: 0xcac2, dontCare: 0xcac3, crc32: 0xcac4 } as const;
const SZ = { fileHdr: 28, chunkHdr: 12, fill: 4, blk: 4096 } as const;

function makeHeader(opts: Partial<SparseHeader>): ByteBuf {
  const fileHdrSz = opts.fileHeaderSize ?? SZ.fileHdr;
  const bytes = new Uint8Array(Math.max(fileHdrSz, SZ.fileHdr));
  const v = new DataView(bytes.buffer);
  v.setUint32(0, opts.magic ?? SPARSE_HEADER_MAGIC, true);
  v.setUint16(4, opts.majorVersion ?? 1, true);
  v.setUint16(6, opts.minorVersion ?? 0, true);
  v.setUint16(8, fileHdrSz, true);
  v.setUint16(10, opts.chunkHeaderSize ?? SZ.chunkHdr, true);
  v.setUint32(12, opts.blockSize ?? SZ.blk, true);
  v.setUint32(16, opts.totalBlocks ?? 1, true);
  v.setUint32(20, opts.totalChunks ?? 0, true);
  v.setUint32(24, opts.imageChecksum ?? 0, true);
  return bytes;
}

function makeChunk(type: number, blocks: number, totalBytes: number, hdrSz = 12): ByteBuf {
  const bytes = new Uint8Array(hdrSz);
  const v = new DataView(bytes.buffer);
  v.setUint16(0, type, true);
  v.setUint32(4, blocks, true);
  v.setUint32(8, totalBytes, true);
  return bytes;
}

function makePattern(length: number, seed: number): ByteBuf {
  return Uint8Array.from({ length }, (_, i) => (seed * 31 + i * 17) & 0xff);
}

function concatBytes(chunks: Uint8Array[]): ByteBuf {
  const out = new Uint8Array(chunks.reduce((sum, item) => sum + item.byteLength, 0));
  let offset = 0;
  for (const item of chunks) {
    out.set(item, offset);
    offset += item.byteLength;
  }
  return out;
}

async function decodeSparseInto(
  blob: Blob, buf: Uint8Array, expectedBlocks: number, expectedBlockSize: number
): Promise<void> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const hdr = parseSparseHeader(bytes);
  assert.deepEqual([hdr.totalBlocks, hdr.blockSize], [expectedBlocks, expectedBlockSize]);
  const view = new DataView(bytes.buffer);
  let offset = hdr.fileHeaderSize;
  let blockCursor = 0;
  for (let i = 0; i < hdr.totalChunks; i += 1) {
    const type = view.getUint16(offset, true);
    const outBlocks = view.getUint32(offset + 4, true);
    const totalBytes = view.getUint32(offset + 8, true);
    const dataStart = offset + hdr.chunkHeaderSize;
    const dataLen = totalBytes - hdr.chunkHeaderSize;
    offset += totalBytes;
    if (type === CHUNK.raw) {
      assert.equal(dataLen, outBlocks * hdr.blockSize);
      buf.set(bytes.subarray(dataStart, dataStart + dataLen), blockCursor * hdr.blockSize);
    } else if (type === CHUNK.fill) {
      assert.equal(dataLen, SZ.fill);
      const pat = bytes.subarray(dataStart, dataStart + SZ.fill);
      const start = blockCursor * hdr.blockSize;
      for (let pos = start; pos < start + outBlocks * hdr.blockSize; pos += SZ.fill) {
        buf.set(pat, pos);
      }
    } else if (type === CHUNK.dontCare) {
      assert.equal(dataLen, 0);
    } else if (type === CHUNK.crc32) {
      assert.deepEqual([dataLen, outBlocks], [SZ.fill, 0]);
    } else {
      assert.fail(`Unexpected sparse chunk type 0x${type.toString(16)}`);
    }
    blockCursor += outBlocks;
  }
  assert.deepEqual([offset, blockCursor], [bytes.byteLength, expectedBlocks]);
}

async function collectAll<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of gen) {
    items.push(item);
  }
  return items;
}

interface ErrorExpectation {
  name: string;
  message: RegExp;
}

interface SplitResult {
  parts: Blob[];
  out: ByteBuf;
}

async function assertRejectsNoOutput(
  blob: Blob, limit: number, expected: RegExp | ErrorExpectation
): Promise<void> {
  const yielded: Blob[] = [];
  await assert.rejects(async () => {
    for await (const part of splitSparseImage(blob, limit)) {
      yielded.push(part);
    }
  }, expected);
  assert.equal(yielded.length, 0);
}

function makeSyntheticBlob(size: number, backing: ByteBuf): Blob {
  const base = new Blob([backing]);
  const slice = (start = 0, end = size) => base.slice(start, Math.min(end, backing.length));
  return { size, slice } as unknown as Blob;
}

async function splitAndDecode(
  blob: Blob, limit: number, totalBlocks: number, blockSize: number, fillMarker: number
): Promise<SplitResult> {
  const parts = await collectAll(splitSparseImage(blob, limit));
  const out = new Uint8Array(totalBlocks * blockSize).fill(fillMarker);
  for (const sub of parts) {
    assert.ok(sub.size <= limit);
    await decodeSparseInto(sub, out, totalBlocks, blockSize);
  }
  return { parts, out };
}

describe("isSparseImage and parseSparseHeader", () => {
  it("detects and validates sparse headers including subarray offsets", () => {
    const hdr = makeHeader({
      minorVersion: 1, fileHeaderSize: 32, chunkHeaderSize: 16,
      blockSize: SZ.blk, totalBlocks: 128, totalChunks: 7, imageChecksum: 0x12345678,
    });
    const subView = concatBytes([new Uint8Array([1, 2, 3, 4]), hdr]).subarray(4);
    const checks = [subView, new Uint8Array(27), new Uint8Array(28)].map(isSparseImage);
    assert.deepEqual(checks, [true, false, false]);
    assert.deepEqual(parseSparseHeader(subView), {
      magic: SPARSE_HEADER_MAGIC, majorVersion: 1, minorVersion: 1, fileHeaderSize: 32,
      chunkHeaderSize: 16, blockSize: SZ.blk, totalBlocks: 128, totalChunks: 7,
      imageChecksum: 0x12345678,
    });
  });

  it("rejects invalid sparse headers", () => {
    const cases: Array<[Uint8Array, RegExp]> = [
      [new Uint8Array(20), /truncated/i], [makeHeader({ magic: 0x11223344 }), /magic/i],
      [makeHeader({ majorVersion: 2 }), /version/i], [makeHeader({ fileHeaderSize: 24 }), /file/i],
      [makeHeader({ chunkHeaderSize: 8 }), /chunk/i], [makeHeader({ blockSize: 0 }), /block/i],
      [makeHeader({ blockSize: 4095 }), /block/i], [makeHeader({ totalBlocks: 0 }), /total blocks/],
    ];
    for (const [input, pattern] of cases) {
      assert.throws(() => parseSparseHeader(input), pattern);
    }
  });
});

describe("splitSparseImage", () => {
  it("yields the original blob directly when size is within maxDownloadSize", async () => {
    const raw = new Blob([makePattern(SZ.blk, 1)]);
    const parts = await collectAll(splitSparseImage(raw, SZ.blk));
    assert.equal(parts.length, 1);
    assert.equal(parts[0], raw);
  });

  it("splits sparse images with RAW, FILL, DONT_CARE, and CRC32 identically", async () => {
    const sparseBlob = new Blob([
      makeHeader({ blockSize: SZ.blk, totalBlocks: 14, totalChunks: 7 }),
      makeChunk(CHUNK.dontCare, 2, SZ.chunkHdr),
      makeChunk(CHUNK.raw, 4, SZ.chunkHdr + 4 * SZ.blk),
      ...[1, 2, 3, 4].map((s) => makePattern(SZ.blk, s)),
      makeChunk(CHUNK.fill, 3, SZ.chunkHdr + SZ.fill), new Uint8Array([0x44, 0x33, 0x22, 0x11]),
      makeChunk(CHUNK.dontCare, 2, SZ.chunkHdr),
      makeChunk(CHUNK.raw, 2, SZ.chunkHdr + 2 * SZ.blk),
      ...[5, 6].map((s) => makePattern(SZ.blk, s)),
      makeChunk(CHUNK.dontCare, 1, SZ.chunkHdr),
      makeChunk(CHUNK.crc32, 0, SZ.chunkHdr + SZ.fill), new Uint8Array([0xef, 0xbe, 0xad, 0xde]),
    ]);
    const expected = new Uint8Array(14 * SZ.blk).fill(0xee);
    await decodeSparseInto(sparseBlob, expected, 14, SZ.blk);
    for (const limit of [2 * SZ.blk + 128, 2 * SZ.blk + 64]) {
      const { parts, out } = await splitAndDecode(sparseBlob, limit, 14, SZ.blk, 0xee);
      assert.ok(parts.length >= 3);
      assert.deepEqual(out, expected);
      assert.deepEqual([out[0], out[13 * SZ.blk]], [0xee, 0xee]);
    }
  });

  it("rejects malformed chunks, truncations, and mismatches without yielding", async () => {
    const limit = SZ.blk + 64;
    const ch = SZ.chunkHdr;
    const twoBlk = new Uint8Array(2 * SZ.blk);
    const r2: BlobPart[] = [makeChunk(CHUNK.raw, 2, ch + twoBlk.byteLength), twoBlk];
    const hdr = (totalBlocks: number, totalChunks: number) =>
      makeHeader({ totalBlocks, totalChunks });
    const badCases: Array<[BlobPart[], RegExp]> = [
      [[makeHeader({ fileHeaderSize: 8192, totalChunks: 1 }).subarray(0, limit + 1)],
        /fileHeaderSize/],
      [[hdr(0, 0), twoBlk], /total blocks/],
      [[hdr(2, 1), makeChunk(0xcaff, 2, ch + twoBlk.byteLength), twoBlk], /Unknown/],
      [[hdr(1, 1), ...r2], /totalBlocks/],
      [[hdr(4, 1), ...r2], /block mismatch/],
      [[hdr(3, 2), ...r2, makeChunk(CHUNK.dontCare, 1, 8)], /Invalid sparse chunk totalBytes/],
      [[hdr(3, 2), ...r2, new Uint8Array(4)], /Truncated sparse chunk header/],
      [[hdr(3, 2), ...r2, makeChunk(CHUNK.raw, 1, ch + SZ.blk), new Uint8Array(99)],
        /Truncated sparse chunk payload/],
      [[hdr(2, 1), makeChunk(CHUNK.raw, 2, ch + SZ.blk), new Uint8Array(SZ.blk + 99)], /RAW chunk/],
      [[hdr(3, 2), ...r2, makeChunk(CHUNK.fill, 1, ch + 8), new Uint8Array(8)], /FILL chunk/],
      [[hdr(3, 2), ...r2, makeChunk(CHUNK.dontCare, 1, ch + 4), new Uint8Array(4)], /DONT_CARE/],
      [[hdr(2, 2), ...r2, makeChunk(CHUNK.crc32, 0, ch)], /CRC32 chunk/],
      [[hdr(2, 2), ...r2, makeChunk(CHUNK.crc32, 1, ch + 4), new Uint8Array(4)], /CRC32 chunk/],
    ];
    for (const [parts, pattern] of badCases) {
      await assertRejectsNoOutput(new Blob(parts), limit, pattern);
    }
  });

  it("splits extended-header sparse images and compact DONT_CARE-only images", async () => {
    const blkSz = 1024;
    const blocks = [0, 1, 2, 3, 4].map((s) => makePattern(blkSz, s + 10));
    const extHdr = makeHeader({
      minorVersion: 2, fileHeaderSize: 32, chunkHeaderSize: 16,
      blockSize: blkSz, totalBlocks: 5, totalChunks: 1,
    });
    const extBlob = new Blob([extHdr, makeChunk(CHUNK.raw, 5, 16 + 5 * blkSz, 16), ...blocks]);
    const ext = await splitAndDecode(extBlob, 2 * blkSz + 64, 5, blkSz, 0xaa);
    assert.equal(ext.parts.length, 3);
    assert.deepEqual(ext.out, concatBytes(blocks));
    const dcParts: BlobPart[] = [
      makeHeader({ totalBlocks: 400, totalChunks: 400 }),
      ...Array.from({ length: 400 }, () => makeChunk(CHUNK.dontCare, 1, SZ.chunkHdr)),
    ];
    const dc = await splitAndDecode(new Blob(dcParts), 4200, 400, SZ.blk, 0x55);
    const dcEnd = dc.out[dc.out.length - 1];
    assert.deepEqual([dc.parts.length, dc.parts[0].size, dc.out[0], dcEnd], [1, 40, 0x55, 0x55]);
  });

  it("splits aligned and unaligned raw images and enforces split limits", async () => {
    const limit = 2 * SZ.blk + 64;
    const aligned = concatBytes([1, 2, 3, 4, 5].map((s) => makePattern(SZ.blk, s + 20)));
    const aRes = await splitAndDecode(new Blob([aligned]), limit, 5, SZ.blk, 0xdd);
    assert.equal(aRes.parts.length, 3);
    assert.deepEqual(aRes.out, aligned);
    const unaligned = makePattern(10000, 77);
    const uRes = await splitAndDecode(new Blob([unaligned]), limit, 3, SZ.blk, 0x99);
    assert.equal(uRes.parts.length, 2);
    assert.deepEqual(uRes.out.subarray(0, 10000), unaligned);
    assert.deepEqual(uRes.out.subarray(10000), new Uint8Array(3 * SZ.blk - 10000));
    const minLimit = 64 + SZ.blk;
    const minRaw = makePattern(SZ.blk * 2 + 123, 9);
    const minBlob = new Blob([minRaw]);
    const mRes = await splitAndDecode(minBlob, minLimit, 3, SZ.blk, 0xcc);
    assert.equal(mRes.parts.length, 3);
    assert.deepEqual(mRes.out.subarray(0, minRaw.byteLength), minRaw);
    const invalidErr = { name: "RangeError", message: /Invalid maxDownloadSize/ };
    for (const badLimit of [0.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assertRejectsNoOutput(new Blob([]), badLimit, invalidErr);
      await assertRejectsNoOutput(minBlob, badLimit, invalidErr);
    }
    await assertRejectsNoOutput(minBlob, minLimit - 1, { name: "RangeError", message: /minimum/ });
    const maxU32 = 0xffffffff;
    const hugeRaw = makeSyntheticBlob((maxU32 + 1) * SZ.blk, new Uint8Array(28));
    await assertRejectsNoOutput(hugeRaw, limit, { name: "RangeError", message: /block count/ });
    const tiny = concatBytes([
      makeHeader({ totalBlocks: 2, totalChunks: 1 }), makeChunk(CHUNK.dontCare, 2, SZ.chunkHdr),
    ]);
    const atMax = makeSyntheticBlob(maxU32, tiny);
    const overMax = makeSyntheticBlob(maxU32 + 1, tiny);
    const pass = await collectAll(splitSparseImage(atMax, maxU32 + 100));
    const clamped = await collectAll(splitSparseImage(overMax, maxU32 + 100));
    assert.deepEqual([pass.length, clamped.length, clamped[0].size], [1, 1, 40]);
    assert.equal(pass[0], atMax);
    assert.notEqual(clamped[0], overMax);
  });
});
