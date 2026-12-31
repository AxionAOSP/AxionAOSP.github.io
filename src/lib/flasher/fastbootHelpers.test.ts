// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_MAX_DOWNLOAD_BYTES,
  FastbootCommandError,
  MAX_DOWNLOAD_UINT32,
  SPARSE_BLOCK_BYTES,
  SPARSE_HEADER_BYTES,
  buildLiveDeviceInfo,
  collectUploadChunks,
  getUnsparseSize,
  parseFlashPartitionName,
  readSparsePrefix,
  requireArg,
  resolveMaxDownloadSize,
  resolveSuperName,
  sanitizeText,
  stripPartitionQualifiers,
} from "./fastbootHelpers";
import {
  SPARSE_HEADER_MAGIC,
  isSparseImage,
} from "./fastbootProtocol";
import {
  parseFastbootUint,
  parseVarBool,
} from "./fastbootTopology";

function makeSparseHeader(
  blockSize: number,
  totalBlocks: number,
  totalChunks: number
): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(SPARSE_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, SPARSE_HEADER_MAGIC, true);
  view.setUint16(4, 1, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, SPARSE_HEADER_BYTES, true);
  view.setUint16(10, 12, true);
  view.setUint32(12, blockSize, true);
  view.setUint32(16, totalBlocks, true);
  view.setUint32(20, totalChunks, true);
  view.setUint32(24, 0, true);
  return bytes;
}

function makeUsbDeviceStub(serialNumber = "USB-SERIAL-01"): USBDevice {
  return { serialNumber } as USBDevice;
}

describe("partition qualifiers and argument validation", () => {
  it("strips slot suffixes and qualifiers while preserving unsuffixed names", () => {
    assert.equal(stripPartitionQualifiers("boot_a"), "boot");
    assert.equal(stripPartitionQualifiers("boot_A"), "boot");
    assert.equal(stripPartitionQualifiers("boot_a :raw"), "boot");
    assert.equal(stripPartitionQualifiers("vendor_boot_b:raw"), "vendor_boot");
    assert.equal(stripPartitionQualifiers("  init_boot_AB  "), "init_boot");
    assert.equal(stripPartitionQualifiers("super"), "super");
  });

  it("parses :raw flash targets and rejects unsupported qualifiers or colons", () => {
    assert.deepEqual(parseFlashPartitionName("boot_a"), {
      targetName: "boot_a", base: "boot", raw: false,
    });
    assert.deepEqual(parseFlashPartitionName("boot_a:raw"), {
      targetName: "boot_a", base: "boot", raw: true,
    });
    assert.deepEqual(parseFlashPartitionName("system:RAW"), {
      targetName: "system", base: "system", raw: true,
    });
    assert.throws(() => parseFlashPartitionName("boot:default"), /Unsupported Fastboot partition/);
    assert.throws(() => parseFlashPartitionName("boot:raw:extra"), /Unsupported Fastboot/);
    assert.throws(() => parseFlashPartitionName(":raw"), /cannot be empty/);
    assert.throws(() => requireArg("super:wipe", "super name", true), /cannot contain colons/);
    assert.throws(() => requireArg("   ", "partition name"), /cannot be empty/);

    const err = new FastbootCommandError("FAILED (remote: locked)");
    assert.ok(err instanceof Error);
    assert.equal(err.name, "FastbootCommandError");
    assert.equal(err.message, "FAILED (remote: locked)");
  });
});

describe("download size, super name, and text sanitization", () => {
  it("resolves positive limits without upward clamping and falls back on invalid inputs", () => {
    assert.equal(resolveMaxDownloadSize(65536), 65536);
    assert.equal(resolveMaxDownloadSize(0x10000000), 0x10000000);
    assert.equal(resolveMaxDownloadSize(MAX_DOWNLOAD_UINT32 + 4096), MAX_DOWNLOAD_UINT32);
    assert.equal(resolveMaxDownloadSize(0.5), DEFAULT_MAX_DOWNLOAD_BYTES);
    assert.equal(resolveMaxDownloadSize(0), DEFAULT_MAX_DOWNLOAD_BYTES);
    assert.equal(resolveMaxDownloadSize(-1024), DEFAULT_MAX_DOWNLOAD_BYTES);
    assert.equal(resolveMaxDownloadSize(Number.NaN), DEFAULT_MAX_DOWNLOAD_BYTES);
    assert.equal(parseFastbootUint("0x20000000"), 0x20000000);
    assert.equal(parseFastbootUint("268435456"), 268435456);
    assert.equal(parseVarBool("  YES "), true);
    assert.equal(parseVarBool(null), null);
  });

  it("falls back to super for sentinel values and colons while preserving custom names", () => {
    assert.equal(resolveSuperName(undefined), "super");
    assert.equal(resolveSuperName("none"), "super");
    assert.equal(resolveSuperName("NOT SUPPORTED"), "super");
    assert.equal(resolveSuperName("super:wipe"), "super");
    assert.equal(resolveSuperName("  super_custom  "), "super_custom");
  });

  it("strips control characters without leaving double spaces", () => {
    const payload252 = "a".repeat(252);
    assert.equal(sanitizeText(payload252), payload252);
    assert.equal(sanitizeText(payload252).length, 252);
    assert.equal(sanitizeText("  ok \r\n\tstatus\u007f  "), "ok status");
    assert.equal(sanitizeText("ok\r\n status"), "ok status");
    assert.equal(sanitizeText("ok \r\n status"), "ok status");
  });
});

describe("sparse image sizing and chunk collection", () => {
  it("computes unsparse sizes for raw, split-aligned, and sparse images", async () => {
    const unalignedRaw = new Blob([new Uint8Array(SPARSE_BLOCK_BYTES * 2 + 123)]);
    assert.equal(await getUnsparseSize(unalignedRaw, 1024 * 1024), unalignedRaw.size);
    assert.equal(await getUnsparseSize(unalignedRaw, 0.5), unalignedRaw.size);
    const aligned = await getUnsparseSize(unalignedRaw, SPARSE_BLOCK_BYTES + 256);
    assert.equal(aligned, SPARSE_BLOCK_BYTES * 3);

    const sparseBlob = new Blob([makeSparseHeader(4096, 16, 1)]);
    assert.equal(await getUnsparseSize(sparseBlob), 65536);
    const overflowSparse = new Blob([makeSparseHeader(0x10000000, 0x10000000, 1)]);
    await assert.rejects(() => getUnsparseSize(overflowSparse), RangeError);
    assert.equal(await readSparsePrefix(new Blob([new Uint8Array(8)])), null);
  });

  it("collects single/split chunks and rejects undersized or truncated inputs", async () => {
    const smallRaw = new Blob([new Uint8Array(4096)]);
    const singleChunks = await collectUploadChunks(smallRaw, 8192);
    assert.equal(singleChunks.length, 1);
    assert.equal(singleChunks[0].size, 4096);

    const splitRaw = new Blob([new Uint8Array(SPARSE_BLOCK_BYTES * 3)]);
    const splitChunks = await collectUploadChunks(splitRaw, SPARSE_BLOCK_BYTES + 128);
    assert.ok(splitChunks.length > 1);
    for (const chunk of splitChunks) {
      assert.ok(chunk.size > 0 && chunk.size <= SPARSE_BLOCK_BYTES + 128);
      assert.equal(isSparseImage(new Uint8Array(await chunk.slice(0, 28).arrayBuffer())), true);
    }

    await assert.rejects(() => collectUploadChunks(splitRaw, 1024), RangeError);

    const rawChunkHdr = new Uint8Array(12);
    const chunkView = new DataView(rawChunkHdr.buffer);
    chunkView.setUint16(0, 0xcac1, true);
    chunkView.setUint32(4, 3, true);
    chunkView.setUint32(8, 12 + SPARSE_BLOCK_BYTES * 3, true);
    const truncatedSparse = new Blob([
      makeSparseHeader(SPARSE_BLOCK_BYTES, 3, 1),
      rawChunkHdr,
      new Uint8Array(SPARSE_BLOCK_BYTES * 2),
    ]);
    await assert.rejects(
      () => collectUploadChunks(truncatedSparse, SPARSE_BLOCK_BYTES + 128),
      /Truncated sparse/
    );
  });

  it("aborts before sparse parsing and rejects 0-byte blobs", async () => {
    const controller = new AbortController();
    controller.abort();
    const malformed = new Blob([new Uint8Array(4096)]);
    await assert.rejects(
      () => collectUploadChunks(malformed, 0, controller.signal),
      /aborted|AbortError/i
    );
    await assert.rejects(
      () => collectUploadChunks(new Blob([]), 8192),
      /Invalid upload chunk size \(0B\)/
    );
  });
});

describe("buildLiveDeviceInfo", () => {
  it("maps fastboot vars into VAB dynamic device info with hex download size", () => {
    const info = buildLiveDeviceInfo(makeUsbDeviceStub("FALLBACK-SERIAL"), {
      product: "cheetah",
      serialno: "DEVICE-99",
      unlocked: "yes",
      secure: "no",
      "current-slot": "_b",
      "slot-count": "2",
      "is-userspace": "yes",
      "dynamic-partition": "true",
      "virtual-ab": "true",
      "snapshot-update-status": "none",
      "super-partition-name": "super_alt",
      "max-download-size": "0x10000000",
    });

    assert.equal(info.mode, "fastbootd");
    assert.equal(info.product, "cheetah");
    assert.equal(info.codename, "cheetah");
    assert.equal(info.serial, "DEVICE-99");
    assert.equal(info.currentSlot, "b");
    assert.equal(info.slotCount, 2);
    assert.equal(info.bootloaderUnlocked, true);
    assert.equal(info.secure, false);
    assert.equal(info.maxDownloadSize, 0x10000000);
    assert.equal(info.hasDynamicPartitions, true);
    assert.equal(info.isVirtualAb, true);
    assert.equal(info.superPartitionName, "super_alt");
    assert.equal(info.detectedTopology, "ab-vab");
  });

  it("falls back to USB serial, decimal download size, and legacy slot inference", () => {
    const info = buildLiveDeviceInfo(makeUsbDeviceStub("USB-ONLY-42"), {
      product: "beryllium",
      "is-userspace": "no",
      "has-slot:boot": "no",
      "dynamic-partition": "no",
      "super-partition-name": "unknown",
      "max-download-size": "67108864",
    });

    assert.equal(info.mode, "fastboot");
    assert.equal(info.serial, "USB-ONLY-42");
    assert.equal(info.slotCount, 0);
    assert.equal(info.currentSlot, null);
    assert.equal(info.maxDownloadSize, 67108864);
    assert.equal(info.hasDynamicPartitions, false);
    assert.equal(info.isVirtualAb, false);
    assert.equal(info.superPartitionName, "super");
    assert.equal(info.detectedTopology, "a-only-legacy");
  });

  it("normalizes mixed-case padded vars, clones rawProperties, and derives AB slotCount", () => {
    const rawVars: Record<string, string> = {
      " Product ": "  panther  ",
      "SERIALNO": "   ",
      "Snapshot-Update-Status": "  MERGING  ",
      "Is-Logical:system_a": "true",
    };
    const info = buildLiveDeviceInfo(makeUsbDeviceStub("  USB-TRIM-7  "), rawVars);
    rawVars[" Product "] = "mutated";
    assert.equal(info.product, "panther");
    assert.equal(info.serial, "USB-TRIM-7");
    assert.equal(info.snapshotUpdateStatus, "merging");
    assert.equal(info.detectedTopology, "ab-vab");
    assert.equal(info.slotCount, 2);
    assert.equal(info.rawProperties[" Product "], "  panther  ");

    const abDynamic = buildLiveDeviceInfo(makeUsbDeviceStub("USB-8"), {
      "is-logical:system_a": "true",
      "snapshot-update-status": "   ",
    });
    assert.equal(abDynamic.detectedTopology, "ab-dynamic");
    assert.equal(abDynamic.slotCount, 2);
    assert.equal(abDynamic.snapshotUpdateStatus, null);
  });
});
