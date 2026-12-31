// SPDX-License-Identifier: Apache-2.0

import type { AdbPacket, UsbConnectionMode } from "./types";

export const ADB_USB_FILTER = { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x01 } as const;

export const ADB_COMMAND = {
  CNXN: 0x4e584e43, AUTH: 0x48545541, OPEN: 0x4e45504f,
  OKAY: 0x59414b4f, WRTE: 0x45545257, CLSE: 0x45534c43,
} as const;

export const ADB_AUTH_TYPE = { TOKEN: 1, SIGNATURE: 2, RSAPUBLICKEY: 3 } as const;
export const ADB_VERSION = 0x01000000;
export const ADB_MAX_DATA = 256 * 1024;
export const SIDELOAD_BLOCK_SIZE = 65536;

export interface DecodedAdbHeader {
  command: number;
  arg0: number;
  arg1: number;
  dataLength: number;
  dataCrc32: number;
  magic: number;
}

type SideloadCommand =
  | {
      type: "block";
      blockIndex: number;
    }
  | { type: "done" }
  | { type: "fail" };

export const ADB_HEADER_SIZE = 24;
const ADB_HEADER_OFFSET = {
  command: 0, arg0: 4, arg1: 8, dataLength: 12, dataCrc32: 16, magic: 20,
} as const;
const ADB_MAGIC_MASK = 0xffffffff;

export const SIDELOAD_COMMAND_BYTES = 8;
const SIDELOAD_COMMAND_DONE = "DONEDONE";
const SIDELOAD_COMMAND_FAIL = "FAILFAIL";
const SIDELOAD_BLOCK_PATTERN = /^[0-9]{8}$/;
const SIDELOAD_TRANSFER_WEIGHT = 47;
const MAX_PERCENT = 100;

const HEX_RADIX = 16;

const BANNER_MODE_BY_SYSTEM: Record<string, UsbConnectionMode> = {
  device: "adb-device", recovery: "adb-recovery", rescue: "adb-recovery",
  sideload: "adb-sideload", bootloader: "fastboot", fastboot: "fastboot",
};

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function computeAdbChecksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    sum = (sum + data[i]) >>> 0;
  }
  return sum >>> 0;
}

export function encodeAdbPacket(packet: AdbPacket): {
  header: Uint8Array<ArrayBuffer>;
  payload: Uint8Array<ArrayBuffer>;
} {
  const header = new Uint8Array(ADB_HEADER_SIZE);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const command = packet.command >>> 0;
  view.setUint32(ADB_HEADER_OFFSET.command, command, true);
  view.setUint32(ADB_HEADER_OFFSET.arg0, packet.arg0 >>> 0, true);
  view.setUint32(ADB_HEADER_OFFSET.arg1, packet.arg1 >>> 0, true);
  view.setUint32(ADB_HEADER_OFFSET.dataLength, packet.data.byteLength >>> 0, true);
  view.setUint32(ADB_HEADER_OFFSET.dataCrc32, computeAdbChecksum(packet.data), true);
  view.setUint32(ADB_HEADER_OFFSET.magic, (command ^ ADB_MAGIC_MASK) >>> 0, true);
  return { header, payload: packet.data };
}

export function decodeAdbHeader(
  headerBytes: Uint8Array, maxDataLength = ADB_MAX_DATA,
): DecodedAdbHeader {
  if (!Number.isSafeInteger(maxDataLength) || maxDataLength < 0) {
    throw new RangeError(`Invalid ADB maxDataLength: ${maxDataLength}`);
  }
  if (headerBytes.byteLength !== ADB_HEADER_SIZE) {
    throw new Error(`Invalid ADB header length: ${headerBytes.byteLength}`);
  }
  const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  const command = view.getUint32(ADB_HEADER_OFFSET.command, true);
  const arg0 = view.getUint32(ADB_HEADER_OFFSET.arg0, true);
  const arg1 = view.getUint32(ADB_HEADER_OFFSET.arg1, true);
  const dataLength = view.getUint32(ADB_HEADER_OFFSET.dataLength, true);
  const dataCrc32 = view.getUint32(ADB_HEADER_OFFSET.dataCrc32, true);
  const magic = view.getUint32(ADB_HEADER_OFFSET.magic, true);
  const expectedMagic = (command ^ ADB_MAGIC_MASK) >>> 0;
  if (magic !== expectedMagic) {
    const expectedHex = expectedMagic.toString(HEX_RADIX);
    const actualHex = magic.toString(HEX_RADIX);
    throw new Error(`Invalid ADB header magic: expected 0x${expectedHex}, got 0x${actualHex}`);
  }
  if (dataLength > maxDataLength) {
    throw new RangeError(`ADB payload length ${dataLength} exceeds max ${maxDataLength}`);
  }
  return { command, arg0, arg1, dataLength, dataCrc32, magic };
}

export function needsZeroLengthPacket(payloadLength: number, maxPacketSize: number): boolean {
  return payloadLength > 0 && maxPacketSize > 0 && payloadLength % maxPacketSize === 0;
}

export function parseAdbBanner(bannerBytes: Uint8Array): {
  mode: UsbConnectionMode;
  serial: string;
  properties: Record<string, string>;
} {
  const nulIndex = bannerBytes.indexOf(0);
  const raw = textDecoder.decode(nulIndex >= 0 ? bannerBytes.subarray(0, nulIndex) : bannerBytes);
  const firstColon = raw.indexOf(":");
  const secondColon = firstColon >= 0 ? raw.indexOf(":", firstColon + 1) : -1;
  const systemType = firstColon >= 0 ? raw.slice(0, firstColon) : raw;
  const serial = secondColon >= 0
    ? raw.slice(firstColon + 1, secondColon)
    : firstColon >= 0 ? raw.slice(firstColon + 1) : "";
  const propSegment = secondColon >= 0 ? raw.slice(secondColon + 1) : "";
  const properties: Record<string, string> = {};
  for (const token of propSegment.split(";")) {
    const eqIndex = token.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = token.slice(0, eqIndex).trim();
    if (
      key.length > 0 &&
      key !== "__proto__" &&
      key !== "constructor" &&
      key !== "prototype" &&
      !(key in Object.prototype)
    ) {
      properties[key] = token.slice(eqIndex + 1).trim();
    }
  }
  const normalized = systemType.trim().toLowerCase();
  const mode = normalized && Object.hasOwn(BANNER_MODE_BY_SYSTEM, normalized)
    ? BANNER_MODE_BY_SYSTEM[normalized]
    : "disconnected";
  return { mode, serial: serial.trim(), properties };
}

export function parseSideloadCommand(bytes: Uint8Array): SideloadCommand {
  if (bytes.byteLength !== SIDELOAD_COMMAND_BYTES) {
    throw new Error(`Invalid sideload command length: ${bytes.byteLength}`);
  }
  const command = textDecoder.decode(bytes);
  if (command === SIDELOAD_COMMAND_DONE) {
    return { type: "done" };
  }
  if (command === SIDELOAD_COMMAND_FAIL) {
    return { type: "fail" };
  }
  if (SIDELOAD_BLOCK_PATTERN.test(command)) {
    return { type: "block", blockIndex: Number(command) };
  }
  throw new Error(`Malformed sideload command: "${command}"`);
}

export function calculateSideloadProgress(
  transferredBytes: number,
  totalBytes: number,
): {
  percent: number;
  xferMultiplier: number;
} {
  if (!Number.isFinite(totalBytes) || !Number.isFinite(transferredBytes) ||
    totalBytes <= 0 || transferredBytes <= 0) {
    return { percent: 0, xferMultiplier: 0 };
  }
  const scaled = Math.floor((transferredBytes * SIDELOAD_TRANSFER_WEIGHT) / totalBytes);
  return { percent: Math.min(MAX_PERCENT, scaled), xferMultiplier: transferredBytes / totalBytes };
}
