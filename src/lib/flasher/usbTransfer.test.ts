// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EMPTY_BYTES } from "./usbDevice";
import {
  runAbortableUsbConnect, transferInExact, transferOutChunked, type ClosableUsbSession,
} from "./usbTransfer";

const IN_ENDPOINT = 1;
const OUT_ENDPOINT = 2;

function createDeferred<T>() {
  let resolvePromise: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: resolvePromise,
  };
}

function createAbortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
}

function makeInResult(
  bytes: readonly number[] | null, status: USBInTransferResult["status"] = "ok"
): USBInTransferResult {
  return {
    data: bytes === null ? null : new DataView(new Uint8Array(bytes).buffer),
    status,
  };
}

function makeOutResult(
  bytesWritten: number, status: USBOutTransferResult["status"] = "ok"
): USBOutTransferResult {
  return {
    bytesWritten,
    status,
  };
}

function toByteArray(data: BufferSource): number[] {
  if (ArrayBuffer.isView(data)) {
    return Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return Array.from(new Uint8Array(data));
}

function assertAbortError(operation: Promise<unknown>): Promise<void> {
  const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError";
  return assert.rejects(operation, isAbort);
}

function createTrackedSession() {
  const tracker = {
    closeCount: 0,
    session: {
      close: async () => {
        tracker.closeCount += 1;
      },
    },
  };
  return tracker;
}

function createMockUsbDevice(overrides: Partial<USBDevice> = {}): USBDevice {
  const noopAsync = async () => undefined;
  const unexpectedTransfer = async (): Promise<never> => {
    throw new Error("Unexpected USB transfer");
  };
  return {
    vendorId: 0x18d1,
    productId: 0x4ee7,
    deviceClass: 0,
    deviceSubclass: 0,
    deviceProtocol: 0,
    manufacturerName: "Test",
    productName: "Device",
    serialNumber: "TEST1234",
    configuration: null,
    configurations: [],
    opened: true,
    open: noopAsync,
    close: noopAsync,
    selectConfiguration: noopAsync,
    claimInterface: noopAsync,
    releaseInterface: noopAsync,
    selectAlternateInterface: noopAsync,
    clearHalt: noopAsync,
    transferIn: unexpectedTransfer,
    transferOut: unexpectedTransfer,
    reset: noopAsync,
    ...overrides,
  };
}

describe("transferOutChunked", () => {
  it("splits payloads by maxChunkSize and resumes after partial writes", async () => {
    const sentChunks: number[][] = [];
    const writtenPlan = [2, 3, 2];
    const usbDevice = createMockUsbDevice({
      transferOut: async (endpoint, data) => {
        assert.equal(endpoint, OUT_ENDPOINT);
        sentChunks.push(toByteArray(data));
        return makeOutResult(writtenPlan.shift() ?? 0);
      },
    });
    await transferOutChunked(usbDevice, OUT_ENDPOINT, new Uint8Array([1, 2, 3, 4, 5, 6, 7]), 3);
    assert.deepEqual(sentChunks, [[1, 2, 3], [3, 4, 5], [6, 7]]);
    await transferOutChunked(createMockUsbDevice(), OUT_ENDPOINT, EMPTY_BYTES, 3);
  });

  it("clears halt on OUT stall and rejects on OUT babble", async () => {
    const clearedHalts: string[] = [];
    const statuses: Array<USBOutTransferResult["status"]> = ["stall", "babble"];
    const usbDevice = createMockUsbDevice({
      clearHalt: async (direction, endpoint) => {
        clearedHalts.push(`${direction}:${endpoint}`);
      },
      transferOut: async () => makeOutResult(0, statuses.shift() ?? "ok"),
    });
    const runOut = () => transferOutChunked(usbDevice, OUT_ENDPOINT, new Uint8Array([1, 2]), 2);
    await assert.rejects(runOut, /OUT endpoint stalled/);
    await assert.rejects(runOut, /OUT endpoint babble/);
    assert.deepEqual(clearedHalts, [`out:${OUT_ENDPOINT}`]);
  });

  it("rejects non-positive and non-integer maxChunkSize values", async () => {
    const payload = new Uint8Array([1]);
    for (const invalidSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        transferOutChunked(createMockUsbDevice(), OUT_ENDPOINT, payload, invalidSize), RangeError
      );
    }
  });

  it("rejects zero, negative, non-integer, and over-length OUT bytesWritten", async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    for (const badWritten of [0, -1, 1.5, Number.NaN, 5]) {
      const device = createMockUsbDevice({ transferOut: async () => makeOutResult(badWritten) });
      await assert.rejects(transferOutChunked(device, OUT_ENDPOINT, payload, 4), /wrote/);
    }
  });

  it("aborts OUT transfer when AbortSignal fires before or mid-transfer", async () => {
    const payload = new Uint8Array([1, 2, 3]);
    const send = (device: USBDevice, signal: AbortSignal) =>
      transferOutChunked(device, OUT_ENDPOINT, payload, 1, signal);
    await assertAbortError(send(createMockUsbDevice(), createAbortedSignal()));
    const midTransfer = new AbortController();
    let transferCalls = 0;
    const usbDevice = createMockUsbDevice({
      transferOut: async () => {
        transferCalls += 1;
        midTransfer.abort();
        return makeOutResult(1);
      },
    });
    await assertAbortError(send(usbDevice, midTransfer.signal));
    assert.equal(transferCalls, 1);
  });

  it("maps post-abort OUT rejection to AbortError and preserves other errors", async () => {
    const payload = new Uint8Array([1, 2]);
    const controller = new AbortController();
    const abortedDevice = createMockUsbDevice({
      transferOut: async () => {
        controller.abort();
        throw new DOMException("Device closed.", "NetworkError");
      },
    });
    const abortedRun = transferOutChunked(
      abortedDevice, OUT_ENDPOINT, payload, 2, controller.signal
    );
    await assertAbortError(abortedRun);
    const disconnectError = new DOMException("Device lost.", "NetworkError");
    const failingDevice = createMockUsbDevice({
      transferOut: async () => {
        throw disconnectError;
      },
    });
    await assert.rejects(
      transferOutChunked(failingDevice, OUT_ENDPOINT, payload, 2, new AbortController().signal),
      (error) => error === disconnectError
    );
  });
});

describe("transferInExact", () => {
  it("returns EMPTY_BYTES without USB transfers when length is zero", async () => {
    assert.equal(await transferInExact(createMockUsbDevice(), IN_ENDPOINT, 0), EMPTY_BYTES);
  });

  it("accumulates multi-chunk IN data and enforces maxEmptyReads", async () => {
    const requestedLengths: number[] = [];
    const responses = [
      makeInResult(null), makeInResult([]), makeInResult([10, 20]),
      makeInResult(null), makeInResult([30, 40, 50]),
    ];
    const usbDevice = createMockUsbDevice({
      transferIn: async (endpoint, length) => {
        assert.equal(endpoint, IN_ENDPOINT);
        requestedLengths.push(length);
        return responses.shift() ?? makeInResult(null);
      },
    });
    const received = await transferInExact(usbDevice, IN_ENDPOINT, 5, 2);
    assert.equal(received.buffer instanceof ArrayBuffer, true);
    assert.deepEqual(Array.from(received), [10, 20, 30, 40, 50]);
    assert.deepEqual(requestedLengths, [5, 5, 5, 3, 3]);
    const silentDevice = createMockUsbDevice({ transferIn: async () => makeInResult(null) });
    await assert.rejects(transferInExact(silentDevice, IN_ENDPOINT, 4, 2), /stopped responding/);
  });

  it("rejects IN chunks larger than the remaining requested length", async () => {
    const responses = [makeInResult([1, 2]), makeInResult([3, 4, 5])];
    const usbDevice = createMockUsbDevice({
      transferIn: async () => responses.shift() ?? makeInResult(null),
    });
    await assert.rejects(transferInExact(usbDevice, IN_ENDPOINT, 4, 1), /returned 3 bytes; max 2/);
  });

  it("clears halt on IN stall even when clearHalt fails and rejects on IN babble", async () => {
    const clearedHalts: string[] = [];
    const statuses: Array<USBInTransferResult["status"]> = ["stall", "babble"];
    const usbDevice = createMockUsbDevice({
      clearHalt: async (direction, endpoint) => {
        clearedHalts.push(`${direction}:${endpoint}`);
        throw new Error("Ignored clearHalt failure");
      },
      transferIn: async () => makeInResult(null, statuses.shift() ?? "ok"),
    });
    await assert.rejects(transferInExact(usbDevice, IN_ENDPOINT, 4), /IN endpoint stalled/);
    await assert.rejects(transferInExact(usbDevice, IN_ENDPOINT, 4), /IN endpoint babble/);
    assert.deepEqual(clearedHalts, [`in:${IN_ENDPOINT}`]);
  });

  it("rejects negative, non-finite, and fractional length or maxEmptyReads", async () => {
    const usbDevice = createMockUsbDevice();
    for (const invalidNumber of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      await assert.rejects(transferInExact(usbDevice, IN_ENDPOINT, invalidNumber, 1), RangeError);
      await assert.rejects(transferInExact(usbDevice, IN_ENDPOINT, 0, invalidNumber), RangeError);
    }
  });

  it("aborts IN transfer when AbortSignal fires before or mid-transfer", async () => {
    const read = (device: USBDevice, signal: AbortSignal) =>
      transferInExact(device, IN_ENDPOINT, 4, 1, signal);
    await assertAbortError(read(createMockUsbDevice(), createAbortedSignal()));
    const midTransfer = new AbortController();
    let transferCalls = 0;
    const usbDevice = createMockUsbDevice({
      transferIn: async () => {
        transferCalls += 1;
        midTransfer.abort();
        return makeInResult([1, 2]);
      },
    });
    await assertAbortError(read(usbDevice, midTransfer.signal));
    assert.equal(transferCalls, 1);
  });

  it("maps post-abort IN rejection to AbortError and preserves other errors", async () => {
    const controller = new AbortController();
    const abortedDevice = createMockUsbDevice({
      transferIn: async () => {
        controller.abort();
        throw new DOMException("Device closed.", "InvalidStateError");
      },
    });
    await assertAbortError(transferInExact(abortedDevice, IN_ENDPOINT, 4, 1, controller.signal));
    const disconnectError = new DOMException("Device lost.", "NetworkError");
    const failingDevice = createMockUsbDevice({
      transferIn: async () => {
        throw disconnectError;
      },
    });
    await assert.rejects(
      transferInExact(failingDevice, IN_ENDPOINT, 4, 1, new AbortController().signal),
      (error) => error === disconnectError
    );
  });
});

describe("runAbortableUsbConnect", () => {
  it("returns connected session, detaches listener, and propagates connect errors", async () => {
    let deviceCloseCount = 0;
    const usbDevice = createMockUsbDevice({
      close: async () => {
        deviceCloseCount += 1;
      },
    });
    const tracked = createTrackedSession();
    const connect = async () => tracked.session;
    assert.equal(await runAbortableUsbConnect(usbDevice, undefined, connect), tracked.session);
    const controller = new AbortController();
    assert.equal(
      await runAbortableUsbConnect(usbDevice, controller.signal, connect), tracked.session
    );
    controller.abort();
    const rejected = runAbortableUsbConnect(usbDevice, new AbortController().signal, async () => {
      throw new Error("Handshake rejected");
    });
    await assert.rejects(rejected, /Handshake rejected/);
    assert.equal(deviceCloseCount, 0);
    assert.equal(tracked.closeCount, 0);
  });

  it("rejects pre-aborted signal without invoking connectFn or closing device", async () => {
    const events: string[] = [];
    const usbDevice = createMockUsbDevice({
      close: async () => {
        events.push("close");
      },
    });
    await assertAbortError(
      runAbortableUsbConnect(usbDevice, createAbortedSignal(), async () => {
        events.push("connect");
        return createTrackedSession().session;
      })
    );
    assert.deepEqual(events, []);
  });

  it("closes usbDevice on abort during in-flight open and late open rejection", async () => {
    const controller = new AbortController();
    const openDeferred = createDeferred<void>();
    const connectDone = createDeferred<void>();
    let isOpened = false;
    let deviceCloseCount = 0;
    const usbDevice = createMockUsbDevice({
      open: async () => {
        await openDeferred.promise;
        isOpened = true;
      },
      close: async () => {
        deviceCloseCount += 1;
        isOpened = false;
      },
    });
    Object.defineProperty(usbDevice, "opened", {
      get() {
        return isOpened;
      },
    });
    const pendingConnect = runAbortableUsbConnect(usbDevice, controller.signal, async () => {
      await usbDevice.open();
      connectDone.resolve();
      throw new Error("Opened after abort");
    });
    controller.abort();
    await assertAbortError(pendingConnect);
    assert.equal(deviceCloseCount, 1);
    openDeferred.resolve();
    await connectDone.promise;
    await Promise.resolve();
    assert.equal(deviceCloseCount, 2);
    assert.equal(isOpened, false);
  });

  it("closes session at most once during settle-vs-abort race and late resolution", async () => {
    const raceController = new AbortController();
    const raceDeferred = createDeferred<ClosableUsbSession>();
    const raceTarget = createTrackedSession();
    const raceConnect = runAbortableUsbConnect(
      createMockUsbDevice(), raceController.signal, () => raceDeferred.promise
    );
    raceDeferred.resolve(raceTarget.session);
    raceController.abort();
    await assertAbortError(raceConnect);
    await Promise.resolve();
    assert.equal(raceTarget.closeCount, 1);
    const lateController = new AbortController();
    const lateDeferred = createDeferred<ClosableUsbSession>();
    const lateTarget = createTrackedSession();
    const lateConnect = runAbortableUsbConnect(
      createMockUsbDevice(), lateController.signal, () => lateDeferred.promise
    );
    lateController.abort();
    await assertAbortError(lateConnect);
    lateDeferred.resolve(lateTarget.session);
    await Promise.resolve();
    assert.equal(lateTarget.closeCount, 1);
  });
});
