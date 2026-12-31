// SPDX-License-Identifier: Apache-2.0
import { MAX_IGNORED_PACKETS, countEmptyWrite, type AdbStreamHandle } from "./adbHelpers";
import {
  ADB_COMMAND, SIDELOAD_BLOCK_SIZE, SIDELOAD_COMMAND_BYTES,
  calculateSideloadProgress, parseSideloadCommand,
} from "./adbProtocol";
import type { AdbPacket, TransferProgress } from "./types";
import { EMPTY_BYTES, assertNotAborted } from "./usbDevice";

interface SideloadQueue {
  buffer: Uint8Array<ArrayBuffer>;
  offset: number;
  length: number;
  closed: boolean;
  emptyWrites: number;
}

interface SideloadContext {
  io: AdbSideloadStreamIo;
  stream: AdbStreamHandle;
  queue: SideloadQueue;
  signal?: AbortSignal;
}

type SideloadProgressInput = {
  transferredBytes: number;
  totalBytes: number;
  startTime: number;
  completed: boolean;
};

export interface AdbSideloadStreamIo {
  readonly maxData: number;
  openStream(destination: string, signal?: AbortSignal): Promise<AdbStreamHandle>;
  readStreamPacket(localId: number, remoteId: number, signal?: AbortSignal): Promise<AdbPacket>;
  sendCommand(
    command: number, arg0: number, arg1: number,
    signal?: AbortSignal, data?: Uint8Array<ArrayBuffer>,
  ): Promise<void>;
  closeStreamQuietly(localId: number, remoteId: number): Promise<void>;
}

export const MAX_SIDELOAD_QUEUE_BYTES = 64 * 1024;

const PROGRESS_THROTTLE_MS = 60;
const SIDELOAD_QUEUE_INITIAL_BYTES = 64;
const MIN_ELAPSED_SECONDS = 0.001;
const SIDELOAD_CLOSED_ERROR = "Recovery closed the ADB sideload stream unexpectedly.";

function emitSideloadProgress(
  onProgress: ((progress: TransferProgress) => void) | undefined, state: SideloadProgressInput,
): void {
  if (!onProgress) {
    return;
  }
  const { transferredBytes, totalBytes, startTime, completed } = state;
  const { percent, xferMultiplier } = calculateSideloadProgress(transferredBytes, totalBytes);
  const elapsedSeconds = Math.max((performance.now() - startTime) / 1000, MIN_ELAPSED_SECONDS);
  onProgress({
    phase: "Sideloading OTA package",
    transferredBytes,
    totalBytes,
    percent: completed ? 100 : percent,
    bytesPerSecond: Math.round(transferredBytes / elapsedSeconds),
    xferMultiplier,
  });
}

function emitThrottledProgress(
  onProgress: ((progress: TransferProgress) => void) | undefined,
  state: SideloadProgressInput,
  lastEmitTime: number | null,
): number | null {
  const now = performance.now();
  if (lastEmitTime !== null && now - lastEmitTime < PROGRESS_THROTTLE_MS) {
    return lastEmitTime;
  }
  emitSideloadProgress(onProgress, state);
  return now;
}

function appendSideloadBytes(queue: SideloadQueue, data: Uint8Array<ArrayBuffer>): void {
  if (data.byteLength === 0) {
    return;
  }
  const nextLength = queue.length + data.byteLength;
  if (nextLength > MAX_SIDELOAD_QUEUE_BYTES) {
    throw new Error("ADB stream receive queue exceeded maximum size.");
  }
  const endOffset = queue.offset + queue.length;
  if (endOffset + data.byteLength > queue.buffer.byteLength) {
    if (nextLength <= queue.buffer.byteLength) {
      queue.buffer.copyWithin(0, queue.offset, endOffset);
    } else {
      let nextCap = Math.max(queue.buffer.byteLength * 2, SIDELOAD_QUEUE_INITIAL_BYTES);
      while (nextCap < nextLength) {
        nextCap *= 2;
      }
      const grown = new Uint8Array(Math.min(nextCap, MAX_SIDELOAD_QUEUE_BYTES));
      if (queue.length > 0) {
        grown.set(queue.buffer.subarray(queue.offset, endOffset));
      }
      queue.buffer = grown;
    }
    queue.offset = 0;
  }
  queue.buffer.set(data, queue.offset + queue.length);
  queue.length = nextLength;
}

function readSideloadCommand(queue: SideloadQueue) {
  const start = queue.offset;
  const command = parseSideloadCommand(
    queue.buffer.subarray(start, start + SIDELOAD_COMMAND_BYTES),
  );
  queue.offset = start + SIDELOAD_COMMAND_BYTES;
  queue.length -= SIDELOAD_COMMAND_BYTES;
  if (queue.length === 0) {
    queue.offset = 0;
  }
  return command;
}

async function pumpSideloadStream(ctx: SideloadContext, waitOkay: boolean): Promise<boolean> {
  const { io, stream, queue, signal } = ctx;
  assertNotAborted(signal);
  let ignoredOkay = 0;
  while (waitOkay || (!queue.closed && queue.length < SIDELOAD_COMMAND_BYTES)) {
    const packet = await io.readStreamPacket(stream.localId, stream.remoteId, signal);
    if (packet.command === ADB_COMMAND.OKAY) {
      if (waitOkay) {
        return true;
      }
      ignoredOkay += 1;
      if (ignoredOkay > MAX_IGNORED_PACKETS) {
        throw new Error("ADB sideload peer exceeded unexpected OKAY packet limit.");
      }
      continue;
    }
    if (packet.command === ADB_COMMAND.CLSE) {
      queue.closed = true;
      if (queue.length >= SIDELOAD_COMMAND_BYTES) {
        return false;
      }
      throw new Error(SIDELOAD_CLOSED_ERROR);
    }
    if (packet.command !== ADB_COMMAND.WRTE) {
      throw new Error(`Unexpected ADB sideload command: 0x${packet.command.toString(16)}.`);
    }
    queue.emptyWrites = countEmptyWrite(queue.emptyWrites, packet.data.byteLength);
    appendSideloadBytes(queue, packet.data);
    await io.sendCommand(ADB_COMMAND.OKAY, stream.localId, stream.remoteId, signal);
  }
  if (!waitOkay && queue.length < SIDELOAD_COMMAND_BYTES) {
    throw new Error(SIDELOAD_CLOSED_ERROR);
  }
  return !queue.closed;
}

async function serveSideloadBlock(
  ctx: SideloadContext, blob: Blob, blockIndex: number,
): Promise<number> {
  const { io, stream, signal } = ctx;
  if (!Number.isSafeInteger(io.maxData) || io.maxData <= 0) {
    throw new Error(`Invalid ADB maxData size: ${io.maxData}.`);
  }
  const offset = blockIndex * SIDELOAD_BLOCK_SIZE;
  if (
    !Number.isSafeInteger(blockIndex) || blockIndex < 0 ||
    !Number.isSafeInteger(offset) || offset >= blob.size
  ) {
    throw new Error(`Recovery requested out-of-range block ${blockIndex}.`);
  }
  const expectedBytes = Math.min(blob.size - offset, SIDELOAD_BLOCK_SIZE);
  assertNotAborted(signal);
  const bytes = new Uint8Array(await blob.slice(offset, offset + expectedBytes).arrayBuffer());
  assertNotAborted(signal);
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(`Sideload block ${blockIndex} read ${bytes.byteLength}/${expectedBytes} B.`);
  }
  let written = 0;
  while (written < bytes.byteLength) {
    const end = Math.min(bytes.byteLength, written + io.maxData);
    const chunk = bytes.subarray(written, end);
    await io.sendCommand(ADB_COMMAND.WRTE, stream.localId, stream.remoteId, signal, chunk);
    written = end;
    if (!(await pumpSideloadStream(ctx, true))) {
      return written;
    }
  }
  return written;
}

export async function runAdbSideload(
  io: AdbSideloadStreamIo,
  blob: Blob,
  onProgress?: (progress: TransferProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  if (!Number.isSafeInteger(blob.size) || blob.size <= 0) {
    throw new Error("Cannot sideload an empty OTA package.");
  }
  const stream = await io.openStream(`sideload-host:${blob.size}:${SIDELOAD_BLOCK_SIZE}`, signal);
  const queue: SideloadQueue = {
    buffer: EMPTY_BYTES, offset: 0, length: 0, closed: false, emptyWrites: 0,
  };
  const ctx: SideloadContext = { io, stream, queue, signal };
  const startTime = performance.now();
  let transferredBytes = 0;
  let lastEmitTime: number | null = null;
  try {
    while (true) {
      assertNotAborted(signal);
      await pumpSideloadStream(ctx, false);
      const command = readSideloadCommand(queue);
      if (command.type === "done") {
        const done = { transferredBytes, totalBytes: blob.size, startTime, completed: true };
        emitSideloadProgress(onProgress, done);
        return;
      }
      if (command.type === "fail" || queue.closed) {
        const message = command.type === "fail"
          ? "Device recovery rejected the OTA package (FAILFAIL)."
          : SIDELOAD_CLOSED_ERROR;
        throw new Error(message);
      }
      transferredBytes += await serveSideloadBlock(ctx, blob, command.blockIndex);
      if (!queue.closed) {
        const state = { transferredBytes, totalBytes: blob.size, startTime, completed: false };
        lastEmitTime = emitThrottledProgress(onProgress, state, lastEmitTime);
      }
    }
  } finally {
    await io.closeStreamQuietly(stream.localId, stream.remoteId);
  }
}
