// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FASTBOOT_USB_FILTER, SPARSE_HEADER_MAGIC, encodeFastbootCommand, formatDownloadCommand,
  hasShortSlotSuffix, isSparseImage, parseFastbootResponse, parseHexUint, parseSparseHeader,
  resolvePartitionTargets, splitSparseImage, type SlotTargetContext,
} from "./fastbootProtocol";

function encodeAscii(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

describe("fastbootProtocol exports and command encoders", () => {
  it("exports standard Fastboot USB filter and sparseImage re-exports", () => {
    assert.equal(FASTBOOT_USB_FILTER.classCode, 0xff);
    assert.equal(FASTBOOT_USB_FILTER.subclassCode, 0x42);
    assert.equal(FASTBOOT_USB_FILTER.protocolCode, 0x03);
    assert.equal(SPARSE_HEADER_MAGIC, 0xed26ff3a);
    assert.equal(typeof isSparseImage, "function");
    assert.equal(typeof parseSparseHeader, "function");
    assert.equal(typeof splitSparseImage, "function");
  });

  it("encodes valid UTF-8 commands as ArrayBuffer-backed Uint8Array", () => {
    const encoded = encodeFastbootCommand("getvar:product");
    assert.ok(encoded.buffer instanceof ArrayBuffer);
    assert.deepEqual(encoded, encodeAscii("getvar:product"));
    const maxAscii = encodeFastbootCommand("a".repeat(4096));
    assert.equal(maxAscii.byteLength, 4096);
    assert.ok(maxAscii.buffer instanceof ArrayBuffer);
  });

  it("rejects empty, NUL-containing, and oversized commands", () => {
    assert.throws(() => encodeFastbootCommand(""), /empty/i);
    assert.throws(() => encodeFastbootCommand("getvar:a\0b"), /NUL/);
    assert.throws(() => encodeFastbootCommand("a".repeat(4097)), RangeError);
    assert.throws(() => encodeFastbootCommand("\u00e9".repeat(2049)), RangeError);
  });

  it("formats positive uint32 download commands and rejects zero or invalid sizes", () => {
    assert.equal(formatDownloadCommand(1), "download:00000001");
    assert.equal(formatDownloadCommand(0x1234), "download:00001234");
    assert.equal(formatDownloadCommand(0xffffffff), "download:ffffffff");
    assert.throws(() => formatDownloadCommand(0), RangeError);
    assert.throws(() => formatDownloadCommand(-1), RangeError);
    assert.throws(() => formatDownloadCommand(0.5), RangeError);
    assert.throws(() => formatDownloadCommand(0x1_0000_0000), RangeError);
    assert.throws(() => formatDownloadCommand(Number.NaN), RangeError);
    assert.throws(() => formatDownloadCommand(Number.POSITIVE_INFINITY), RangeError);
  });

  it("parses strict hex unsigned integers and rejects malformed or overflowing values", () => {
    assert.equal(parseHexUint("0"), 0);
    assert.equal(parseHexUint("0x20000000"), 0x20000000);
    assert.equal(parseHexUint("0X1F000000"), 0x1f000000);
    assert.equal(parseHexUint("  0xf900000  "), 0xf900000);
    assert.equal(parseHexUint("00001000"), 0x1000);
    assert.equal(parseHexUint("deadbeef"), 0xdeadbeef);
    assert.equal(parseHexUint("0x1fffffffffffff"), Number.MAX_SAFE_INTEGER);
    assert.equal(parseHexUint(null), null);
    assert.equal(parseHexUint(undefined), null);
    assert.equal(parseHexUint(""), null);
    assert.equal(parseHexUint("   "), null);
    assert.equal(parseHexUint("0x"), null);
    assert.equal(parseHexUint("0x12zz"), null);
    assert.equal(parseHexUint("-10"), null);
    assert.equal(parseHexUint("NaN"), null);
    assert.equal(parseHexUint("0x20000000000000"), null);
  });
});

describe("parseFastbootResponse", () => {
  it("decodes OKAY, FAIL, and INFO responses truncated at the first NUL byte", () => {
    const emptyOkay = parseFastbootResponse(encodeAscii("OKAY"));
    assert.equal(emptyOkay.status, "OKAY");
    assert.equal(emptyOkay.payload, "");
    assert.equal(emptyOkay.dataLength, undefined);
    const staleOkay = parseFastbootResponse(encodeAscii("OKAY0.4\0stale"));
    assert.equal(staleOkay.status, "OKAY");
    assert.equal(staleOkay.payload, "0.4");
    const failure = parseFastbootResponse(encodeAscii("FAILunknown command\0junk"));
    assert.equal(failure.status, "FAIL");
    assert.equal(failure.payload, "unknown command");
    const infoResponse = parseFastbootResponse(encodeAscii("INFOerasing flash\0old"));
    assert.equal(infoResponse.status, "INFO");
    assert.equal(infoResponse.payload, "erasing flash");
  });

  it("decodes NUL-terminated TEXT responses and non-zero subarray slices", () => {
    const terminated = parseFastbootResponse(encodeAscii("TEXThello\0ignored"));
    assert.equal(terminated.status, "TEXT");
    assert.equal(terminated.payload, "hello");
    const plainText = parseFastbootResponse(encodeAscii("TEXTplain"));
    assert.equal(plainText.status, "TEXT");
    assert.equal(plainText.payload, "plain");
    const paddedBuffer = encodeAscii("____OKAYcheetah");
    const slicedResponse = parseFastbootResponse(paddedBuffer.subarray(4));
    assert.equal(slicedResponse.status, "OKAY");
    assert.equal(slicedResponse.payload, "cheetah");
  });

  it("decodes 8-digit hex DATA responses with NUL-terminated stale padding", () => {
    const smallData = parseFastbootResponse(encodeAscii("DATA00001000\0stale"));
    assert.equal(smallData.status, "DATA");
    assert.equal(smallData.payload, "00001000");
    assert.equal(smallData.dataLength, 0x1000);
    const maxData = parseFastbootResponse(encodeAscii("DATAffffffff\0\0"));
    assert.equal(maxData.status, "DATA");
    assert.equal(maxData.payload, "ffffffff");
    assert.equal(maxData.dataLength, 0xffffffff);
  });

  it("rejects truncated frames, unknown prefixes, and malformed DATA lengths", () => {
    assert.throws(() => parseFastbootResponse(new Uint8Array(0)), /Truncated/);
    assert.throws(() => parseFastbootResponse(encodeAscii("OKA")), /Truncated/);
    assert.throws(() => parseFastbootResponse(encodeAscii("XXXXbad")), /Unknown/);
    assert.throws(() => parseFastbootResponse(encodeAscii("okay0.4")), /Unknown/);
    assert.throws(() => parseFastbootResponse(encodeAscii("DATA1234")), /DATA/);
    assert.throws(() => parseFastbootResponse(encodeAscii("DATA1234zzzz")), /DATA/);
    assert.throws(() => parseFastbootResponse(encodeAscii("DATA000012345")), /DATA/);
    assert.throws(() => parseFastbootResponse(encodeAscii("DATA0x001234")), /DATA/);
    assert.throws(() => parseFastbootResponse(encodeAscii("DATA0000\x00100")), /DATA/);
    assert.throws(() => parseFastbootResponse(encodeAscii("DATA\0\0\0\0\0\0\0\0")), /DATA/);
  });
});

describe("resolvePartitionTargets", () => {
  it("matches short _a and _b slot suffixes only when a base name is present", () => {
    assert.equal(hasShortSlotSuffix("boot_a"), true);
    assert.equal(hasShortSlotSuffix("system_b"), true);
    assert.equal(hasShortSlotSuffix("_a"), false);
    assert.equal(hasShortSlotSuffix("_b"), false);
    assert.equal(hasShortSlotSuffix("boot_ab"), false);
    assert.equal(hasShortSlotSuffix("boot"), false);
  });

  it("preserves explicit _a, _b, and _ab suffixes and trims whitespace", () => {
    const abDevice = { slotCount: 2, currentSlot: "b" };
    assert.deepEqual(resolvePartitionTargets("  boot_ab  ", "all", abDevice), ["boot_ab"]);
    assert.deepEqual(resolvePartitionTargets("boot_a", "b", abDevice), ["boot_a"]);
    assert.deepEqual(resolvePartitionTargets("boot_b", "all", abDevice), ["boot_b"]);
    assert.deepEqual(
      resolvePartitionTargets("vendor_boot_a:default", "all", abDevice), ["vendor_boot_a:default"]
    );
    assert.throws(() => resolvePartitionTargets("   ", "active", abDevice), /empty/i);
    assert.throws(() => resolvePartitionTargets(":default", "active", abDevice), /empty/i);
  });

  it("applies all slot policies and rejects unknown active slots on A/B devices", () => {
    const abSlotB: SlotTargetContext = { slotCount: 2, currentSlot: " _B " };
    const abNullSlot: SlotTargetContext = { slotCount: 2, currentSlot: null };
    const abEmptySlot: SlotTargetContext = { slotCount: 2, currentSlot: "" };
    const abInvalidSlot: SlotTargetContext = { slotCount: 2, currentSlot: "INVALID" };
    assert.deepEqual(resolvePartitionTargets(" boot ", "active", abSlotB), ["boot_b"]);
    assert.throws(() => resolvePartitionTargets("boot", "active", abNullSlot), /current-slot/i);
    assert.throws(() => resolvePartitionTargets("boot", "active", abEmptySlot), /current-slot/i);
    assert.throws(() => resolvePartitionTargets("boot", "active", abInvalidSlot), /current-slot/i);
    assert.deepEqual(resolvePartitionTargets("boot", "all", abSlotB), ["boot_a", "boot_b"]);
    assert.deepEqual(resolvePartitionTargets("boot", "a", abSlotB), ["boot_a"]);
    assert.deepEqual(resolvePartitionTargets("boot", "b", abSlotB), ["boot_b"]);
    assert.deepEqual(resolvePartitionTargets("boot", "ab-suffix", abSlotB), ["boot_ab"]);
    assert.deepEqual(resolvePartitionTargets("boot", "none", abSlotB), ["boot"]);
    assert.deepEqual(
      resolvePartitionTargets("vendor_boot:default", "all", abSlotB),
      ["vendor_boot_a:default", "vendor_boot_b:default"]
    );
  });

  it("honors explicit hasSlot overrides and keeps non-A/B partitions unsuffixed", () => {
    const abUnslotted = { slotCount: 2, currentSlot: "a", hasSlot: false };
    const explicitSlotted = { slotCount: 0, currentSlot: "b", hasSlot: true };
    const aOnlyDevice = { slotCount: 0, currentSlot: null };
    const nanSlotDevice = { slotCount: Number.NaN, currentSlot: "a" };
    assert.deepEqual(resolvePartitionTargets("super", "all", abUnslotted), ["super"]);
    assert.deepEqual(resolvePartitionTargets("boot", "active", explicitSlotted), ["boot_b"]);
    assert.deepEqual(resolvePartitionTargets("boot", "all", aOnlyDevice), ["boot"]);
    assert.deepEqual(resolvePartitionTargets("boot", "active", nanSlotDevice), ["boot"]);
    assert.deepEqual(resolvePartitionTargets("boot", "ab-suffix", aOnlyDevice), ["boot_ab"]);
  });
});
