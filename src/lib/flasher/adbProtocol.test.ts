// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADB_AUTH_TYPE, ADB_COMMAND, ADB_MAX_DATA, ADB_USB_FILTER, ADB_VERSION, SIDELOAD_BLOCK_SIZE,
  calculateSideloadProgress, computeAdbChecksum, decodeAdbHeader, encodeAdbPacket,
  needsZeroLengthPacket, parseAdbBanner, parseSideloadCommand,
} from "./adbProtocol";
import type { UsbConnectionMode } from "./types";

const textEncoder = new TextEncoder();
const toBytes = (value: string): Uint8Array<ArrayBuffer> => textEncoder.encode(value);

describe("adbProtocol packet framing and ZLP", () => {
  it("exports expected constants and computes byte-sum checksums", () => {
    assert.deepEqual({
      filter: ADB_USB_FILTER, command: ADB_COMMAND, auth: ADB_AUTH_TYPE,
      version: ADB_VERSION, maxData: ADB_MAX_DATA, sideloadBlock: SIDELOAD_BLOCK_SIZE,
    }, {
      filter: { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x01 },
      command: { CNXN: 0x4e584e43, AUTH: 0x48545541, OPEN: 0x4e45504f,
        OKAY: 0x59414b4f, WRTE: 0x45545257, CLSE: 0x45534c43 },
      auth: { TOKEN: 1, SIGNATURE: 2, RSAPUBLICKEY: 3 },
      version: 0x01000000, maxData: 256 * 1024, sideloadBlock: 65536,
    });
    assert.equal(computeAdbChecksum(new Uint8Array(0)), 0);
    assert.equal(computeAdbChecksum(new Uint8Array([1, 2, 3, 255])), 261);
  });

  it("round-trips packet framing and enforces length, magic, and maxDataLength bounds", () => {
    const payload = toBytes("host::features=shell_v2,cmd\0");
    const { header, payload: outPayload } = encodeAdbPacket({ command: ADB_COMMAND.CNXN,
      arg0: ADB_VERSION, arg1: ADB_MAX_DATA, data: payload });
    assert.equal(header.byteLength, 24);
    assert.equal(outPayload, payload);
    const padded = new Uint8Array(32);
    padded.set(header, 4);
    assert.deepEqual(decodeAdbHeader(padded.subarray(4, 28)), {
      command: ADB_COMMAND.CNXN, arg0: ADB_VERSION, arg1: ADB_MAX_DATA,
      dataLength: payload.byteLength, dataCrc32: computeAdbChecksum(payload),
      magic: (ADB_COMMAND.CNXN ^ 0xffffffff) >>> 0,
    });
    assert.throws(() => decodeAdbHeader(new Uint8Array(23)));
    assert.throws(() => decodeAdbHeader(new Uint8Array(25)));
    const { header: okayHeader } = encodeAdbPacket({ command: ADB_COMMAND.OKAY, arg0: 1, arg1: 2,
      data: new Uint8Array(0) });
    const view = new DataView(okayHeader.buffer);
    view.setUint32(12, ADB_MAX_DATA, true);
    assert.equal(decodeAdbHeader(okayHeader).dataLength, ADB_MAX_DATA);
    assert.throws(() => decodeAdbHeader(okayHeader, ADB_MAX_DATA - 1));
    for (const oversized of [ADB_MAX_DATA + 1, 0xffffffff]) {
      view.setUint32(12, oversized, true);
      assert.throws(() => decodeAdbHeader(okayHeader));
    }
    for (const badLimit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => decodeAdbHeader(okayHeader, badLimit));
    }
    view.setUint32(12, 0, true);
    okayHeader[20] ^= 0x01;
    assert.throws(() => decodeAdbHeader(okayHeader));
  });

  it("detects USB zero-length packet boundaries", () => {
    const cases: [number, number, boolean][] = [
      [512, 512, true], [1024, 512, true], [4096, 1024, true], [0, 512, false],
      [24, 512, false], [513, 512, false], [512, 0, false], [-512, 512, false],
    ];
    for (const [len, mps, expected] of cases) {
      assert.equal(needsZeroLengthPacket(len, mps), expected);
    }
  });
});

describe("adbProtocol banners and sideload", () => {
  it("parses banners with NUL truncation, rescue mode, and prototype-key filtering", () => {
    const cases: [string, UsbConnectionMode, string, Record<string, string>][] = [
      ["device::ro.product.name=panther;ro.product.model=Pixel 7;ro.product.device=panther;" +
        "features=shell_v2,cmd\0", "adb-device", "",
        { "ro.product.name": "panther", "ro.product.model": "Pixel 7",
          "ro.product.device": "panther", features: "shell_v2,cmd" }],
      ["recovery:SER999:ro.product.device=cheetah;badtoken;=skip;features=cmd",
        "adb-recovery", "SER999", { "ro.product.device": "cheetah", features: "cmd" }],
      ["device:S1:ro.product.device=panther\0;ro.product.device=bad;extra=1",
        "adb-device", "S1", { "ro.product.device": "panther" }],
      ["rescue:RSC01", "adb-recovery", "RSC01", {}], ["sideload::", "adb-sideload", "", {}],
      ["bootloader:FB01:", "fastboot", "FB01", {}], ["host", "disconnected", "", {}],
    ];
    for (const [raw, mode, serial, properties] of cases) {
      assert.deepEqual(parseAdbBanner(toBytes(raw)), { mode, serial, properties });
    }
    const sanitized = parseAdbBanner(toBytes("device::ro.product.device=panther;" +
      "__proto__=x;constructor=y;prototype=z;toString=w"));
    assert.deepEqual(sanitized.properties, { "ro.product.device": "panther" });
    assert.equal(Object.hasOwn(sanitized.properties, "__proto__"), false);
    assert.equal(typeof sanitized.properties.toString, "function");
  });

  it("parses sideload host commands and calculates AOSP progress scaling", () => {
    assert.deepEqual(parseSideloadCommand(toBytes("00000023")), { type: "block", blockIndex: 23 });
    assert.deepEqual(parseSideloadCommand(toBytes("00000000")), { type: "block", blockIndex: 0 });
    assert.deepEqual(parseSideloadCommand(toBytes("DONEDONE")), { type: "done" });
    assert.deepEqual(parseSideloadCommand(toBytes("FAILFAIL")), { type: "fail" });
    for (const bad of ["BAD00001", "0000023", "000000023"]) {
      assert.throws(() => parseSideloadCommand(toBytes(bad)));
    }
    for (const [sent, total] of [[0, 1000], [-10, 1000], [100, 0], [Number.NaN, 1000]]) {
      assert.deepEqual(calculateSideloadProgress(sent, total), { percent: 0, xferMultiplier: 0 });
    }
    assert.deepEqual(calculateSideloadProgress(1000, 1000), { percent: 47, xferMultiplier: 1 });
    assert.deepEqual(calculateSideloadProgress(2130, 1000), { percent: 100, xferMultiplier: 2.13 });
    assert.equal(calculateSideloadProgress(5000, 1000).percent, 100);
  });
});
