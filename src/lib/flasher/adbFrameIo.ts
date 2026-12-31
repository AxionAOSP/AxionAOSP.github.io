// SPDX-License-Identifier: Apache-2.0
import {
  ADB_COMMAND,
  ADB_HEADER_SIZE,
  computeAdbChecksum,
  decodeAdbHeader,
  encodeAdbPacket,
  needsZeroLengthPacket,
} from "./adbProtocol";
import type { AdbPacket } from "./types";
import {
  EMPTY_BYTES, assertNotAborted, toUint8Array, type BulkInterfaceInfo,
} from "./usbDevice";
import {
  DEFAULT_MAX_EMPTY_READS,
  assertTransferOk,
  awaitTransfer,
  transferOutChunked,
} from "./usbTransfer";

export const ADB_HEADER_BYTES = ADB_HEADER_SIZE;
const DEFAULT_MAX_IGNORED_PACKETS = 256;

const MAX_UINT32 = 0xffffffff;
const MIN_BULK_IN_PACKET_BYTES = 512;

export interface AdbReadBuffer {
  data: Uint8Array<ArrayBuffer>;
  offset: number;
}
export interface AdbFrameIoTarget {
  iface: BulkInterfaceInfo;
  maxData: number;
  markCorrupted: () => void;
  readBuffer: AdbReadBuffer;
}
export function createAdbReadBuffer(): AdbReadBuffer {
  return { data: EMPTY_BYTES, offset: 0 };
}

function resetReadBuffer(buffer: AdbReadBuffer): void {
  buffer.data = EMPTY_BYTES;
  buffer.offset = 0;
}

function alignBulkReadSize(needed: number, inPacketSize: number): number {
  const packetSize = Math.max(
    MIN_BULK_IN_PACKET_BYTES, Number.isSafeInteger(inPacketSize) ? inPacketSize : 0,
  );
  const remainder = needed % packetSize;
  return remainder === 0 ? needed : needed + (packetSize - remainder);
}

async function readAlignedChunk(
  usbDevice: USBDevice, iface: BulkInterfaceInfo, remaining: number, signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const requestedLength = alignBulkReadSize(remaining, iface.inPacketSize);
  const result = await awaitTransfer(
    () => usbDevice.transferIn(iface.inEndpoint, requestedLength), signal,
  );
  await assertTransferOk(usbDevice, "in", iface.inEndpoint, result.status);
  const chunk = toUint8Array(result.data);
  if (chunk.byteLength > requestedLength) {
    throw new Error(
      `USB IN transfer returned ${chunk.byteLength} bytes; max ${requestedLength}.`,
    );
  }
  return chunk;
}

function takeBufferedBytes(buffer: AdbReadBuffer, length: number): Uint8Array<ArrayBuffer> | null {
  const available = buffer.data.byteLength - buffer.offset;
  if (available < length) return null;
  if (buffer.offset === 0 && available === length) {
    const whole = buffer.data;
    resetReadBuffer(buffer);
    return whole;
  }
  const out = buffer.data.slice(buffer.offset, buffer.offset + length);
  buffer.offset += length;
  if (buffer.offset === buffer.data.byteLength) resetReadBuffer(buffer);
  return out;
}

async function readAlignedExact(
  usbDevice: USBDevice, target: AdbFrameIoTarget, length: number, signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  assertNotAborted(signal);
  if (length === 0) return EMPTY_BYTES;
  const buffer = target.readBuffer;
  const buffered = takeBufferedBytes(buffer, length);
  if (buffered) return buffered;
  const output = new Uint8Array(length);
  let written = buffer.data.byteLength - buffer.offset;
  if (written > 0) {
    output.set(buffer.data.subarray(buffer.offset), 0);
    resetReadBuffer(buffer);
  }
  for (let emptyReads = 0; written < length;) {
    assertNotAborted(signal);
    const remaining = length - written;
    const chunk = await readAlignedChunk(usbDevice, target.iface, remaining, signal);
    if (chunk.byteLength === 0) {
      if ((emptyReads += 1) > DEFAULT_MAX_EMPTY_READS) {
        throw new Error("USB device stopped responding on IN endpoint.");
      }
      continue;
    }
    emptyReads = 0;
    if (chunk.byteLength <= remaining) {
      output.set(chunk, written);
      written += chunk.byteLength;
    } else {
      output.set(chunk.subarray(0, remaining), written);
      buffer.data = chunk.slice(remaining);
      buffer.offset = 0;
      written = length;
    }
  }
  return output;
}

interface AdbStreamReadOptions {
  localId: number;
  remoteId: number;
  maxIgnored?: number;
  signal?: AbortSignal;
}

function assertValidMaxData(maxData: number): void {
  if (!Number.isSafeInteger(maxData) || maxData < 0) {
    throw new RangeError(`Invalid ADB maxData limit: ${maxData}.`);
  }
}

function assertValidStreamId(name: string, value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > MAX_UINT32) {
    throw new RangeError(`Invalid ADB ${name}: ${value}.`);
  }
}

async function writePartWithZlp(
  usbDevice: USBDevice,
  iface: BulkInterfaceInfo,
  part: Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<void> {
  await transferOutChunked(usbDevice, iface.outEndpoint, part, undefined, signal);
  if (!needsZeroLengthPacket(part.byteLength, iface.outPacketSize)) {
    return;
  }
  const zlpResult = await awaitTransfer(
    () => usbDevice.transferOut(iface.outEndpoint, EMPTY_BYTES), signal,
  );
  await assertTransferOk(usbDevice, "out", iface.outEndpoint, zlpResult.status, "ZLP transfer");
}

export async function writeAdbFrame(
  usbDevice: USBDevice,
  target: AdbFrameIoTarget,
  packet: AdbPacket,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  assertValidMaxData(target.maxData);
  if (packet.data.byteLength > target.maxData) {
    throw new RangeError(
      `ADB payload length ${packet.data.byteLength} exceeds max ${target.maxData}.`,
    );
  }
  const { header, payload } = encodeAdbPacket(packet);
  const parts = payload.byteLength > 0 ? [header, payload] : [header];
  try {
    for (const part of parts) {
      await writePartWithZlp(usbDevice, target.iface, part, signal);
    }
  } catch (error) {
    target.markCorrupted();
    throw error;
  }
}

export async function readAdbFrame(
  usbDevice: USBDevice,
  target: AdbFrameIoTarget,
  signal?: AbortSignal,
): Promise<AdbPacket> {
  assertNotAborted(signal);
  assertValidMaxData(target.maxData);
  try {
    const rawHeader = await readAlignedExact(usbDevice, target, ADB_HEADER_BYTES, signal);
    const header = decodeAdbHeader(rawHeader, target.maxData);
    const data = header.dataLength > 0
      ? await readAlignedExact(usbDevice, target, header.dataLength, signal)
      : EMPTY_BYTES;
    if (
      header.dataLength > 0 &&
      header.dataCrc32 !== 0 &&
      computeAdbChecksum(data) !== header.dataCrc32
    ) {
      throw new Error("ADB packet payload checksum mismatch.");
    }
    return {
      command: header.command,
      arg0: header.arg0,
      arg1: header.arg1,
      data,
    };
  } catch (error) {
    resetReadBuffer(target.readBuffer);
    target.markCorrupted();
    throw error;
  }
}

function matchesAdbStreamPacket(
  packet: AdbPacket,
  localId: number,
  remoteId: number,
): boolean {
  if (packet.arg1 !== localId) {
    return false;
  }
  if (remoteId === 0) {
    return (
      (packet.command === ADB_COMMAND.OKAY && packet.arg0 !== 0) ||
      packet.command === ADB_COMMAND.CLSE
    );
  }
  return (
    ((packet.command === ADB_COMMAND.OKAY || packet.command === ADB_COMMAND.WRTE) &&
      packet.arg0 === remoteId) ||
    (packet.command === ADB_COMMAND.CLSE &&
      (packet.arg0 === remoteId || packet.arg0 === 0))
  );
}

export async function readAdbStreamPacket(
  usbDevice: USBDevice,
  target: AdbFrameIoTarget,
  options: AdbStreamReadOptions,
): Promise<AdbPacket> {
  const {
    localId,
    remoteId,
    maxIgnored = DEFAULT_MAX_IGNORED_PACKETS,
    signal,
  } = options;
  assertNotAborted(signal);
  assertValidMaxData(target.maxData);
  assertValidStreamId("localId", localId, 1);
  assertValidStreamId("remoteId", remoteId, 0);
  if (!Number.isSafeInteger(maxIgnored) || maxIgnored < 0) {
    throw new RangeError(`Invalid maxIgnored packet limit: ${maxIgnored}.`);
  }
  for (let ignored = 0; ignored <= maxIgnored; ignored += 1) {
    const packet = await readAdbFrame(usbDevice, target, signal);
    if (matchesAdbStreamPacket(packet, localId, remoteId)) {
      return packet;
    }
  }
  throw new Error("ADB stream received too many unrelated packets.");
}
