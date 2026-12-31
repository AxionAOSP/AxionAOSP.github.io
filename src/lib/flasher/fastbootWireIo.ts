// SPDX-License-Identifier: Apache-2.0

import {
  FastbootCommandError, sanitizeText, type LogCallback, type ProgressCallback,
} from "./fastbootHelpers";
import { encodeFastbootCommand, parseFastbootResponse } from "./fastbootProtocol";
import type { FastbootResponse } from "./types";
import { assertNotAborted, toUint8Array, type BulkInterfaceInfo } from "./usbDevice";
import { awaitTransfer, transferOutChunked } from "./usbTransfer";

export const MAX_RESPONSE_INFO_PACKETS = 16384;
export const FASTBOOT_PACKET_MAX_BYTES = 256;
export const STREAM_CHUNK_BYTES = 1024 * 1024;

const PROGRESS_INTERVAL_MS = 60;
const MAX_EMPTY_ZLP_READS = 4;
const EMPTY_OR_STALL_MESSAGE = "Fastboot USB endpoint stalled or returned empty packet.";

export interface FastbootWireTarget {
  iface: BulkInterfaceInfo;
  assertActive: () => void;
  markPoisoned: () => void;
  onLog?: LogCallback;
}

interface FastbootCommandContext {
  device: USBDevice;
  target: FastbootWireTarget;
  command: string;
  expectData?: boolean;
  onInfo?: (line: string) => void;
  signal?: AbortSignal;
}

type FastbootResponseOptions = Omit<FastbootCommandContext, "device" | "target">;

interface FastbootStreamContext {
  device: USBDevice;
  target: FastbootWireTarget;
  blob: Blob;
  totalBytes: number;
  phase?: string;
  onProgress?: ProgressCallback;
  signal?: AbortSignal;
}

function flushFastbootText(
  target: FastbootWireTarget, text: string, onInfo?: (line: string) => void, prefix = "",
): string {
  if (text.length > 0) {
    const formatted = `${prefix}${text}`;
    onInfo?.(formatted);
    target.onLog?.("info", formatted);
  }
  return "";
}

function emitStreamProgress(
  context: FastbootStreamContext, sentBytes: number, startMs: number,
  lastReportMs: number | null,
): number | null {
  if (!context.onProgress) {
    return lastReportMs;
  }
  const nowMs = performance.now();
  if (
    sentBytes < context.totalBytes
    && lastReportMs !== null
    && nowMs - lastReportMs < PROGRESS_INTERVAL_MS
  ) {
    return lastReportMs;
  }
  const elapsedSeconds = Math.max((nowMs - startMs) / 1000, 0.001);
  context.onProgress({
    phase: context.phase ?? "Sending image",
    transferredBytes: sentBytes,
    totalBytes: context.totalBytes,
    percent: Math.min(100, Math.round((sentBytes / context.totalBytes) * 100)),
    bytesPerSecond: Math.round(sentBytes / elapsedSeconds),
  });
  return nowMs;
}

export async function runFastbootWire<T>(
  target: FastbootWireTarget, action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof FastbootCommandError)) {
      target.markPoisoned();
    }
    throw error;
  }
}

export async function sendFastbootCommand(
  device: USBDevice, target: FastbootWireTarget, command: string, signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  target.assertActive();
  const encoded = encodeFastbootCommand(command);
  await transferOutChunked(device, target.iface.outEndpoint, encoded, undefined, signal);
  target.assertActive();
}

export async function readFastbootPacket(
  device: USBDevice, target: FastbootWireTarget, signal?: AbortSignal,
): Promise<FastbootResponse> {
  const readSize = Math.max(FASTBOOT_PACKET_MAX_BYTES, target.iface.inPacketSize);
  for (let emptyReads = 0; emptyReads <= MAX_EMPTY_ZLP_READS; emptyReads += 1) {
    assertNotAborted(signal);
    target.assertActive();
    const result = await awaitTransfer(
      () => device.transferIn(target.iface.inEndpoint, readSize), signal,
    );
    target.assertActive();
    if (result.status === "stall") {
      await device.clearHalt("in", target.iface.inEndpoint).catch(() => undefined);
      throw new DOMException(EMPTY_OR_STALL_MESSAGE, "NetworkError");
    }
    if (result.status === "babble") {
      throw new Error("Fastboot USB IN endpoint babble error during transfer.");
    }
    const bytes = toUint8Array(result.data);
    if (bytes.byteLength > 0) {
      return parseFastbootResponse(bytes);
    }
  }
  throw new DOMException(EMPTY_OR_STALL_MESSAGE, "NetworkError");
}

export async function readFastbootResponse(
  device: USBDevice, target: FastbootWireTarget, options: FastbootResponseOptions,
): Promise<FastbootResponse> {
  const { command, expectData = false, onInfo, signal } = options;
  let infoCount = 0;
  let textBuffer = "";
  for (;;) {
    const parsed = await readFastbootPacket(device, target, signal);
    if (parsed.status === "INFO" || parsed.status === "TEXT") {
      infoCount += 1;
      if (infoCount > MAX_RESPONSE_INFO_PACKETS) {
        throw new Error(`Fastboot "${command}" exceeded ${MAX_RESPONSE_INFO_PACKETS} packets.`);
      }
      if (parsed.status === "TEXT") {
        textBuffer += parsed.payload;
      } else {
        textBuffer = flushFastbootText(target, textBuffer, onInfo);
        flushFastbootText(target, sanitizeText(parsed.payload), onInfo, "(bootloader) ");
      }
      continue;
    }
    textBuffer = flushFastbootText(target, textBuffer, onInfo);
    if (parsed.status === "FAIL") {
      const detail = sanitizeText(parsed.payload) || "unknown";
      throw new FastbootCommandError(`Fastboot "${command}" failed: ${detail}`);
    }
    if ((parsed.status === "DATA") !== expectData) {
      throw new Error(`Unexpected Fastboot ${parsed.status} response to "${command}".`);
    }
    return parsed;
  }
}

export async function executeFastbootCommand(
  context: FastbootCommandContext,
): Promise<FastbootResponse> {
  const { device, target, command, expectData = false, onInfo, signal } = context;
  assertNotAborted(signal);
  target.assertActive();
  const encoded = encodeFastbootCommand(command);
  return runFastbootWire(target, async () => {
    await transferOutChunked(device, target.iface.outEndpoint, encoded, undefined, signal);
    return readFastbootResponse(device, target, { command, expectData, onInfo, signal });
  });
}

export async function streamFastbootBlob(context: FastbootStreamContext): Promise<void> {
  const { device, target, blob, totalBytes, signal } = context;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > blob.size) {
    throw new RangeError(`Invalid Fastboot stream byte length: ${totalBytes}.`);
  }
  const startMs = performance.now();
  let sentBytes = 0;
  let lastReportMs: number | null = null;
  while (sentBytes < totalBytes) {
    assertNotAborted(signal);
    target.assertActive();
    const end = Math.min(sentBytes + STREAM_CHUNK_BYTES, totalBytes);
    const chunk = new Uint8Array(await blob.slice(sentBytes, end).arrayBuffer());
    assertNotAborted(signal);
    target.assertActive();
    if (chunk.byteLength === 0) {
      throw new Error("Unexpected end of image blob during Fastboot download.");
    }
    await transferOutChunked(device, target.iface.outEndpoint, chunk, undefined, signal);
    target.assertActive();
    sentBytes += chunk.byteLength;
    lastReportMs = emitStreamProgress(context, sentBytes, startMs, lastReportMs);
  }
}
