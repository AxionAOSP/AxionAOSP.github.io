// SPDX-License-Identifier: Apache-2.0

import {
  EMPTY_BYTES, assertNotAborted, createAbortError, toTransferBuffer, toUint8Array,
} from "./usbDevice";

export const DEFAULT_MAX_EMPTY_READS = 4;
const DEFAULT_MAX_OUT_CHUNK_BYTES = 1024 * 1024;

export interface ClosableUsbSession {
  close(): Promise<void>;
}

interface AbortRaceHandle {
  promise: Promise<never>;
  reject: (reason: unknown) => void;
}

function validateTransferInArgs(length: number, maxEmptyReads: number): void {
  const validLength = Number.isSafeInteger(length) && length >= 0;
  const validEmptyLimit = Number.isSafeInteger(maxEmptyReads) && maxEmptyReads >= 0;
  if (!validLength || !validEmptyLimit) {
    throw new RangeError("USB IN length and maxEmptyReads must be non-negative integers.");
  }
}

export async function assertTransferOk(
  usbDevice: USBDevice, direction: "in" | "out", endpoint: number,
  status: "ok" | "stall" | "babble", context = "transfer"
): Promise<void> {
  if (status === "stall") {
    await usbDevice.clearHalt(direction, endpoint).catch(() => undefined);
    throw new Error(`USB ${direction.toUpperCase()} endpoint stalled during ${context}.`);
  }
  if (status === "babble") {
    throw new Error(`USB ${direction.toUpperCase()} endpoint babble error during ${context}.`);
  }
}

export async function awaitTransfer<T>(
  operation: () => Promise<T>, signal?: AbortSignal
): Promise<T> {
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    throw error;
  }
  assertNotAborted(signal);
  return result;
}

export async function transferOutChunked(
  usbDevice: USBDevice, outEndpoint: number, bytes: Uint8Array,
  maxChunkSize = DEFAULT_MAX_OUT_CHUNK_BYTES, signal?: AbortSignal
): Promise<void> {
  assertNotAborted(signal);
  if (!Number.isSafeInteger(maxChunkSize) || maxChunkSize <= 0) {
    throw new RangeError("USB OUT max chunk size must be a positive integer.");
  }
  let offset = 0;
  while (offset < bytes.byteLength) {
    assertNotAborted(signal);
    const end = Math.min(offset + maxChunkSize, bytes.byteLength);
    const chunkLength = end - offset;
    const chunk = bytes.subarray(offset, end);
    const result = await awaitTransfer(
      () => usbDevice.transferOut(outEndpoint, toTransferBuffer(chunk)), signal
    );
    await assertTransferOk(usbDevice, "out", outEndpoint, result.status);
    const written = result.bytesWritten;
    if (!Number.isSafeInteger(written) || written <= 0 || written > chunkLength) {
      throw new Error(`USB OUT transfer wrote ${written}/${chunkLength} bytes.`);
    }
    offset += written;
  }
}

export async function transferInExact(
  usbDevice: USBDevice, inEndpoint: number, length: number,
  maxEmptyReads = DEFAULT_MAX_EMPTY_READS, signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  assertNotAborted(signal);
  validateTransferInArgs(length, maxEmptyReads);
  if (length === 0) {
    return EMPTY_BYTES;
  }
  const buffer = new Uint8Array(length);
  let offset = 0;
  let emptyReads = 0;
  while (offset < length) {
    assertNotAborted(signal);
    const remaining = length - offset;
    const result = await awaitTransfer(() => usbDevice.transferIn(inEndpoint, remaining), signal);
    await assertTransferOk(usbDevice, "in", inEndpoint, result.status);
    const chunk = toUint8Array(result.data);
    if (chunk.byteLength === 0) {
      emptyReads += 1;
      if (emptyReads > maxEmptyReads) {
        throw new Error("USB device stopped responding on IN endpoint.");
      }
      continue;
    }
    emptyReads = 0;
    if (chunk.byteLength > remaining) {
      throw new Error(`USB IN transfer returned ${chunk.byteLength} bytes; max ${remaining}.`);
    }
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buffer;
}

function closeQuietly(target: ClosableUsbSession): Promise<void> {
  try {
    return Promise.resolve(target.close()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

function createAbortPromise(): AbortRaceHandle {
  let rejectAbort: (reason: unknown) => void = () => undefined;
  const promise = new Promise<never>((resolve, reject) => {
    void resolve;
    rejectAbort = reject;
  });
  void promise.catch(() => undefined);
  return {
    promise,
    reject: rejectAbort,
  };
}

function attachPostAbortCleanup<T extends ClosableUsbSession>(
  connectPromise: Promise<T>, usbDevice: USBDevice, signal: AbortSignal,
  closeSessionOnce: (session: T) => Promise<void>
): void {
  void connectPromise.then(
    (session) => {
      if (signal.aborted) {
        void closeSessionOnce(session);
      }
    },
    () => {
      if (signal.aborted && usbDevice.opened) {
        void closeQuietly(usbDevice);
      }
    }
  );
}

export async function runAbortableUsbConnect<T extends ClosableUsbSession>(
  usbDevice: USBDevice, signal: AbortSignal | undefined, connectFn: () => Promise<T>
): Promise<T> {
  assertNotAborted(signal);
  if (!signal) {
    return connectFn();
  }
  const abortRace = createAbortPromise();
  let closePromise: Promise<void> | null = null;
  const closeSessionOnce = (session: T): Promise<void> => {
    closePromise ??= closeQuietly(session);
    return closePromise;
  };
  const onAbort = () => {
    void closeQuietly(usbDevice);
    abortRace.reject(createAbortError());
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const connectPromise = connectFn();
    attachPostAbortCleanup(connectPromise, usbDevice, signal, closeSessionOnce);
    const session = await Promise.race([connectPromise, abortRace.promise]);
    if (signal.aborted) {
      await closeSessionOnce(session);
      throw createAbortError();
    }
    return session;
  } catch (error) {
    if (signal.aborted) {
      throw createAbortError();
    }
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
