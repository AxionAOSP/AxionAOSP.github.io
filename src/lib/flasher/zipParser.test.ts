// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { readZipDirectory, readZipEntryBlob, readZipEntryBytes } from "./zipParser";

const textEncoder = new TextEncoder();

interface EntryOverrides {
  rawName?: Uint8Array;
  deflate?: boolean;
  cdFlags?: number;
  cdExtra?: Uint8Array;
  patchLocal?: (view: DataView) => void;
  patchCd?: (view: DataView) => void;
}

interface ArchiveOptions {
  comment?: Uint8Array;
  zip64?: boolean | "match32";
  patchEocd?: (view: DataView) => void;
  patchZip64?: (view: DataView) => void;
  patchLocator?: (view: DataView) => void;
}

type Field = [number, number];
type ZipSpec = [string, Uint8Array, EntryOverrides?];

interface StructSpec {
  size: number;
  u16?: Field[];
  u32?: Field[];
  u64?: [number, number | bigint][];
  patch?: (view: DataView) => void;
  blobs?: [number, Uint8Array][];
}

function packStruct({ size, u16 = [], u32 = [], u64 = [], patch, blobs = [] }: StructSpec) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  u16.forEach(([off, val]) => view.setUint16(off, val, true));
  u32.forEach(([off, val]) => view.setUint32(off, val, true));
  u64.forEach(([off, val]) => view.setBigUint64(off, BigInt(val), true));
  blobs.forEach(([off, data]) => bytes.set(data, off));
  patch?.(view);
  return bytes;
}

const patchU16 = (off: number, val: number) => (view: DataView) => view.setUint16(off, val, true);
const patchU32 = (off: number, val: number) => (view: DataView) => view.setUint32(off, val, true);
const patchU64 = (off: number, val: number | bigint) => (view: DataView) =>
  view.setBigUint64(off, BigInt(val), true);

function deflateSpec(name: string, data: Uint8Array, patchCd: (view: DataView) => void): ZipSpec {
  return [name, data, {
    deflate: true,
    patchCd,
  }];
}

function buildZip64Extra(values: number[], disk?: number, prefix = new Uint8Array(0)) {
  const size = values.length * 8 + (disk === undefined ? 0 : 4);
  const off = prefix.length;
  const u32: Field[] = disk === undefined ? [] : [[off + 4 + values.length * 8, disk]];
  return packStruct({
    size: off + 4 + size,
    u16: [[off, 0x0001], [off + 2, size]],
    u32,
    u64: values.map((val, idx): Field => [off + 4 + idx * 8, val]),
    blobs: [[0, prefix]],
  });
}

function encodeEntry(
  nameStr: string, content: Uint8Array, payload: Uint8Array, off: number, ov: EntryOverrides = {},
) {
  const name = ov.rawName ?? textEncoder.encode(nameStr);
  const method = ov.deflate ? 8 : 0;
  const flags = ov.cdFlags ?? 0;
  const crc = crc32(content);
  const extra = ov.cdExtra ?? new Uint8Array(0);
  return [
    packStruct({
      size: 30 + name.length,
      u16: [[6, flags], [8, method], [26, name.length]],
      u32: [[0, 0x04034b50], [14, crc]],
      patch: ov.patchLocal,
      blobs: [[30, name]],
    }),
    packStruct({
      size: 46 + name.length + extra.length,
      u16: [[8, flags], [10, method], [28, name.length], [30, extra.length]],
      u32: [[0, 0x02014b50], [16, crc], [20, payload.length], [24, content.length], [42, off]],
      patch: ov.patchCd,
      blobs: [[46, name], [46 + name.length, extra]],
    }),
  ];
}

function buildZipTail(count: number, dirSize: number, offset: number, opt: ArchiveOptions) {
  const useZ64 = Boolean(opt.zip64 || opt.patchZip64 || opt.patchLocator);
  const sent = useZ64 && opt.zip64 !== "match32";
  const comment = opt.comment ?? new Uint8Array(0);
  const z64Parts = useZ64 ? [
    packStruct({
      size: 56,
      u32: [[0, 0x06064b50]],
      u64: [[4, 44], [24, count], [32, count], [40, dirSize], [48, offset]],
      patch: opt.patchZip64,
    }),
    packStruct({
      size: 20,
      u32: [[0, 0x07064b50], [16, 1]],
      u64: [[8, offset + dirSize]],
      patch: opt.patchLocator,
    }),
  ] : [];
  const eocd = packStruct({
    size: 22 + comment.length,
    u16: [[8, sent ? 0xffff : count], [10, sent ? 0xffff : count], [20, comment.length]],
    u32: [
      [0, 0x06054b50],
      [12, sent ? 0xffffffff : dirSize],
      [16, sent ? 0xffffffff : offset],
    ],
    patch: opt.patchEocd,
    blobs: [[22, comment]],
  });
  return [...z64Parts, eocd];
}

function buildZip(entries: ZipSpec[], opt: ArchiveOptions = {}): Blob {
  const locals: Uint8Array<ArrayBuffer>[] = [];
  const centrals: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const [filename, content, ov] of entries) {
    const payload = new Uint8Array(ov?.deflate ? deflateRawSync(content) : content);
    const [lh, ch] = encodeEntry(filename, content, payload, offset, ov);
    locals.push(lh, payload);
    centrals.push(ch);
    offset += lh.length + payload.length;
  }
  const dirSize = centrals.reduce((sum, part) => sum + part.length, 0);
  return new Blob([...locals, ...centrals, ...buildZipTail(entries.length, dirSize, offset, opt)]);
}

async function expectDirReject(entries: ZipSpec[], opt: ArchiveOptions, pattern: RegExp) {
  await assert.rejects(() => readZipDirectory(buildZip(entries, opt)), pattern);
}

async function expectEntryReject(entry: ZipSpec, pattern: RegExp, checkBlob = false) {
  const archive = buildZip([entry]);
  const [record] = await readZipDirectory(archive);
  await assert.rejects(() => readZipEntryBytes(archive, record), pattern);
  if (checkBlob) {
    await assert.rejects(() => readZipEntryBlob(archive, record), pattern);
  }
}

describe("zipParser", () => {
  it("reads Stored, Deflate, empty entries, CRC-32, and EOCD-magic comments", async () => {
    const boot = textEncoder.encode("ANDROID_BOOT_IMAGE");
    const vendor = textEncoder.encode("VENDOR_BOOT_DEFLATED_".repeat(16));
    const empty = new Uint8Array(0);
    const comment = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0x61, 0x78, 0x69, 0x6f, 0x6e]);
    const archive = buildZip([
      ["boot.img", boot], ["vendor_boot.img", vendor, { deflate: true }],
      ["empty_store.txt", empty], ["empty_deflate.txt", empty, { deflate: true }],
    ], { comment });
    const entries = await readZipDirectory(archive);
    assert.deepEqual(entries.map((entry) => entry.crc32), [crc32(boot), crc32(vendor), 0, 0]);
    const readBlob = async (idx: number) =>
      new Uint8Array(await (await readZipEntryBlob(archive, entries[idx])).arrayBuffer());
    assert.deepEqual(await readBlob(0), boot);
    const vendorBytes = await readZipEntryBytes(archive, entries[1]);
    assert.ok(vendorBytes.buffer instanceof ArrayBuffer);
    assert.deepEqual(vendorBytes, vendor);
    assert.deepEqual(await readBlob(1), vendor);
    assert.equal((await readZipEntryBytes(archive, entries[2], 0)).byteLength, 0);
    assert.equal((await readZipEntryBytes(archive, entries[3], 0)).byteLength, 0);
    assert.equal((await readZipDirectory(buildZip([]))).length, 0);
  });

  it("parses ZIP64 EOCD, matching 32-bit EOCD, and APPNOTE extra field order", async () => {
    const full = textEncoder.encode("ZIP64_FULL_MARKER_DATA");
    const part = textEncoder.encode("ZIP64_PARTIAL_ORDER_DATA");
    const compA = deflateRawSync(full);
    const prefix = new Uint8Array([0x55, 0x54, 0x04, 0x00, 1, 2, 3, 4]);
    const archive = buildZip([
      ["full.bin", full, {
        deflate: true,
        cdExtra: buildZip64Extra([full.length, compA.length, 0], 0),
        patchCd: (view) => {
          [20, 24, 42].forEach((off) => view.setUint32(off, 0xffffffff, true));
          view.setUint16(34, 0xffff, true);
        },
      }],
      ["partial.bin", part, {
        cdExtra: buildZip64Extra([part.length, 38 + compA.length], undefined, prefix),
        patchCd: (view) => [24, 42].forEach((off) => view.setUint32(off, 0xffffffff, true)),
      }],
    ], { zip64: true });
    const [entryA, entryB] = await readZipDirectory(archive);
    assert.deepEqual(await readZipEntryBytes(archive, entryA), full);
    assert.deepEqual(await readZipEntryBytes(archive, entryB), part);
    const matched = buildZip([["m.bin", full]], { zip64: "match32" });
    assert.deepEqual(await readZipEntryBytes(matched, (await readZipDirectory(matched))[0]), full);
  });

  it("enforces UTF-8 filename flag and rejects malformed UTF-8 and bad CRC-32", async () => {
    const raw = textEncoder.encode("utf8-and-crc-check");
    const flip = Uint8Array.from(raw, (byte, idx) => (idx === 0 ? byte ^ 0x01 : byte));
    const utf8Name = "firmware/caf\u00e9-\u65e5\u672c\u8a9e.img";
    const validUtf8 = buildZip([[utf8Name, raw, { cdFlags: 0x0800 }]]);
    assert.equal((await readZipDirectory(validUtf8))[0].filename, utf8Name);
    await expectDirReject([["bad", raw, {
      rawName: new Uint8Array([0xff, 0xfe, 0x80]),
      cdFlags: 0x0800,
    }]], {}, /UTF-8/i);
    const crcErr = /CRC-32 mismatch/i;
    const badSt = new Uint8Array(await buildZip([["s.bin", raw]]).arrayBuffer());
    badSt[35] ^= 0x01;
    const badBlob = new Blob([badSt]);
    const [stEntry] = await readZipDirectory(badBlob);
    await assert.rejects(() => readZipEntryBytes(badBlob, stEntry), crcErr);
    await expectEntryReject(deflateSpec("d.bin", flip, patchU32(16, crc32(raw))), crcErr, true);
  });

  it("enforces maxBytes caps on Bytes, Blob, default Deflate cap, and zip bombs", async () => {
    const data = textEncoder.encode("A".repeat(128));
    const zip = buildZip([["d.bin", data, { deflate: true }], ["s.bin", data]]);
    const [defEntry, stoEntry] = await readZipDirectory(zip);
    assert.deepEqual(await readZipEntryBytes(zip, defEntry, 128), data);
    assert.equal((await readZipEntryBlob(zip, defEntry, 128)).size, 128);
    assert.equal((await readZipEntryBlob(zip, stoEntry)).size, 128);
    for (const [entry, cap, err] of [
      [defEntry, 127, /maxBytes/], [stoEntry, 127, /maxBytes/],
      [defEntry, -1, RangeError], [defEntry, 1.5, RangeError], [defEntry, Number.NaN, RangeError],
    ] as const) {
      await assert.rejects(() => readZipEntryBytes(zip, entry, cap), err);
      await assert.rejects(() => readZipEntryBlob(zip, entry, cap), err);
    }
    const hugeZip = buildZip([deflateSpec("h.bin", data, patchU32(24, 256 * 1024 * 1024 + 1))]);
    const [hugeEntry] = await readZipDirectory(hugeZip);
    await assert.rejects(() => readZipEntryBytes(hugeZip, hugeEntry), /maxBytes/);
    await assert.rejects(() => readZipEntryBlob(hugeZip, hugeEntry), /maxBytes/);
    const bombZip = buildZip([deflateSpec("b.bin", new Uint8Array(256 * 1024), patchU32(24, 64))]);
    const [bombEntry] = await readZipDirectory(bombZip);
    for (const cap of [128, undefined]) {
      await assert.rejects(() => readZipEntryBytes(bombZip, bombEntry, cap), /exceeds limit/i);
      await assert.rejects(() => readZipEntryBlob(bombZip, bombEntry, cap), /exceeds limit/i);
    }
  });

  it("rejects encrypted entries, unsupported methods, mismatches, and multi-disk", async () => {
    const data = textEncoder.encode("secret");
    await expectDirReject([["cd-enc.bin", data, { cdFlags: 0x0001 }]], {}, /encrypted/i);
    await expectEntryReject(["enc.bin", data, { patchLocal: patchU16(6, 1) }], /encrypted/i, true);
    await expectEntryReject(["bz.bin", data, { patchCd: patchU16(10, 12) }], /Unsupported/, true);
    await expectEntryReject(["m.bin", data, { patchCd: patchU16(10, 8) }], /method mismatch/, true);
    await expectDirReject([], { patchEocd: patchU16(4, 1) }, /Multi-disk/i);
    await expectDirReject([["one.bin", data]], { patchEocd: patchU16(8, 0) }, /Multi-disk/i);
    await expectDirReject([], { patchLocator: patchU32(16, 2) }, /Multi-disk/i);
    await expectDirReject([], { patchZip64: patchU32(16, 1) }, /Multi-disk/i);
    await expectDirReject([["disk.bin", data, { patchCd: patchU16(34, 1) }]], {}, /Multi-disk/i);
  });

  it("rejects ZIP64/EOCD mismatches, oversized CD, and corrupt headers", async () => {
    const sample = textEncoder.encode("abc");
    await assert.rejects(() => readZipDirectory(new Blob([new Uint8Array(10)])), /too small/i);
    await assert.rejects(() => readZipDirectory(new Blob([new Uint8Array(40)])), /EOCD|Directory/i);
    const marker = patchU32(24, 0xffffffff);
    const tooLarge = 64 * 1024 * 1024 + 1;
    const cdBig = /Central Directory too large/i;
    await expectDirReject([], { patchEocd: patchU32(12, tooLarge) }, cdBig);
    await expectDirReject([], { patchZip64: patchU64(40, tooLarge) }, cdBig);
    for (const patchEocd of [patchU16(10, 0), patchU32(12, 1), patchU32(16, 1)]) {
      await expectDirReject([["a.bin", sample]], {
        zip64: true,
        patchEocd,
      }, /disagrees/i);
    }
    const unsafeInt = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1);
    await expectDirReject([], { patchLocator: patchU64(8, unsafeInt) }, /safe integer/i);
    await expectDirReject([["miss.bin", sample, { patchCd: marker }]], {}, /Missing required/);
    await expectDirReject([["trunc.bin", sample, {
      cdExtra: new Uint8Array([0x01, 0x00, 0x04, 0x00, 1, 2, 3, 4]),
      patchCd: marker,
    }]], {}, /Truncated ZIP64 extra/);
    const many = (v: DataView) => [24, 32].forEach((o) => v.setBigUint64(o, BigInt(65537), true));
    await expectDirReject([], { patchZip64: many }, /maximum entry count/i);
    await expectDirReject([["a.bin", sample]], { patchEocd: patchU32(12, 9999) }, /past end/i);
    await expectDirReject([["st.bin", sample, { patchCd: patchU32(24, 99) }]], {}, /size mismatch/);
    await expectEntryReject(["bad.bin", sample, { patchLocal: patchU32(0, 0xdeadbeef) }], /local/i);
    await expectEntryReject(["ov.bin", sample, { patchLocal: patchU16(28, 4096) }], /overflow/i);
    await expectEntryReject(deflateSpec("short.bin", sample, patchU32(24, 50)), /size mismatch/i);
  });
});
