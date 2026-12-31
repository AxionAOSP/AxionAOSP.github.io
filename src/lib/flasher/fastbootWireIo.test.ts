// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FastbootCommandError } from "./fastbootHelpers";
import {
  FASTBOOT_PACKET_MAX_BYTES, MAX_RESPONSE_INFO_PACKETS, STREAM_CHUNK_BYTES,
  executeFastbootCommand, readFastbootPacket, readFastbootResponse, runFastbootWire,
  sendFastbootCommand, streamFastbootBlob, type FastbootWireTarget,
} from "./fastbootWireIo";
import type { TransferProgress } from "./types";
import type { BulkInterfaceInfo } from "./usbDevice";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface QueuedInResult {
  status: USBInTransferResult["status"];
  bytes?: Uint8Array<ArrayBuffer>;
}

interface MockTargetHandle {
  target: FastbootWireTarget;
  logs: string[];
  isPoisoned: () => boolean;
  invalidate: () => void;
}

class MockFastbootUsb {
  readonly outWrites: Uint8Array[] = [];
  readonly clearedHalts: string[] = [];
  readonly rxQueue: QueuedInResult[] = [];
  inCalls = 0;
  onTransferIn?: (callIndex: number) => void;
  onTransferOut?: (callIndex: number) => void;

  createTarget(): MockTargetHandle {
    let active = true;
    let corrupted = false;
    const logs: string[] = [];
    const iface: BulkInterfaceInfo = {
      configurationValue: 1, interfaceNumber: 0, alternateSetting: 0,
      inEndpoint: 1, outEndpoint: 2, inPacketSize: 512, outPacketSize: 512,
    };
    const target: FastbootWireTarget = {
      iface,
      assertActive: () => {
        if (!active) {
          throw new Error("Fastboot USB session is no longer active.");
        }
      },
      markPoisoned: () => {
        corrupted = true;
      },
      onLog: (level, message) => {
        logs.push(`${level}:${message}`);
      },
    };
    return {
      target,
      logs,
      isPoisoned: () => corrupted,
      invalidate: () => {
        active = false;
      },
    };
  }

  asUsbDevice(): USBDevice {
    return this as unknown as USBDevice;
  }

  enqueuePacket(text: string): void {
    this.rxQueue.push({ status: "ok", bytes: textEncoder.encode(text) });
  }

  async transferOut(endpoint: number, data: BufferSource): Promise<USBOutTransferResult> {
    assert.equal(endpoint, 2);
    const callIndex = this.outWrites.length;
    const view = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = view.slice();
    this.outWrites.push(copy);
    this.onTransferOut?.(callIndex);
    return { bytesWritten: copy.byteLength, status: "ok" };
  }

  async transferIn(endpoint: number, length: number): Promise<USBInTransferResult> {
    assert.equal(endpoint, 1);
    assert.ok(length >= FASTBOOT_PACKET_MAX_BYTES);
    const callIndex = this.inCalls;
    this.inCalls += 1;
    this.onTransferIn?.(callIndex);
    const next = this.rxQueue.shift();
    const bytes = next?.bytes;
    return {
      data: bytes ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null,
      status: next?.status ?? "ok",
    };
  }

  async clearHalt(direction: "in" | "out", endpointNumber: number): Promise<void> {
    this.clearedHalts.push(`${direction}:${endpointNumber}`);
  }
}

describe("fastbootWireIo", () => {
  it("handles INFO, raw TEXT concatenation, 252-byte OKAY, and DATA responses", async () => {
    const mock = new MockFastbootUsb();
    const { target, logs, isPoisoned } = mock.createTarget();
    const infoLines: string[] = [];
    const maxPayload = "x".repeat(FASTBOOT_PACKET_MAX_BYTES - 4);
    mock.enqueuePacket("TEXTline1\n");
    mock.enqueuePacket("TEXTline2");
    mock.enqueuePacket("INFOboot\u0007loader");
    mock.enqueuePacket(`OKAY${maxPayload}`);
    mock.enqueuePacket("DATA00000400");

    const okResp = await executeFastbootCommand({
      device: mock.asUsbDevice(),
      target,
      command: "getvar:all",
      onInfo: (line) => {
        infoLines.push(line);
      },
    });
    await sendFastbootCommand(mock.asUsbDevice(), target, "download:00000400");
    const dataResp = await readFastbootResponse(mock.asUsbDevice(), target, {
      command: "download:00000400",
      expectData: true,
    });

    assert.equal(textDecoder.decode(mock.outWrites[0]), "getvar:all");
    assert.equal(textDecoder.decode(mock.outWrites[1]), "download:00000400");
    assert.equal(okResp.payload, maxPayload);
    assert.equal(dataResp.dataLength, 1024);
    assert.deepEqual(infoLines, ["line1\nline2", "(bootloader) boot loader"]);
    assert.deepEqual(logs, ["info:line1\nline2", "info:(bootloader) boot loader"]);
    assert.equal(isPoisoned(), false);
  });

  it("throws FastbootCommandError on FAIL without poisoning wire target", async () => {
    const mock = new MockFastbootUsb();
    const { target, isPoisoned } = mock.createTarget();
    mock.enqueuePacket("FAILunknown\u0007command");

    await assert.rejects(
      executeFastbootCommand({ device: mock.asUsbDevice(), target, command: "oem bad" }),
      (error: unknown) => {
        assert.ok(error instanceof FastbootCommandError);
        assert.match(error.message, /unknown command/);
        return true;
      },
    );
    assert.equal(isPoisoned(), false);
  });

  it("enforces MAX_RESPONSE_INFO_PACKETS bound and poisons on overflow", async () => {
    const mock = new MockFastbootUsb();
    const { target, isPoisoned } = mock.createTarget();
    for (let index = 0; index <= MAX_RESPONSE_INFO_PACKETS; index += 1) {
      mock.enqueuePacket("INFOtick");
    }

    await assert.rejects(
      runFastbootWire(target, () =>
        readFastbootResponse(mock.asUsbDevice(), target, { command: "oem flood" })),
      /exceeded 16384 packets/,
    );
    assert.equal(isPoisoned(), true);
  });

  it("raises NetworkError DOMException and poisons on stalled or empty USB IN", async () => {
    const cases: QueuedInResult[] = [
      { status: "stall" },
      { status: "ok", bytes: new Uint8Array(0) },
    ];
    for (const queued of cases) {
      const mock = new MockFastbootUsb();
      const handle = mock.createTarget();
      mock.rxQueue.push(queued);
      await assert.rejects(
        runFastbootWire(handle.target, () =>
          readFastbootPacket(mock.asUsbDevice(), handle.target)),
        { name: "NetworkError" },
      );
      assert.equal(handle.isPoisoned(), true);
      if (queued.status === "stall") {
        assert.deepEqual(mock.clearedHalts, ["in:1"]);
      }
    }
  });

  it("stops response loop and blob writes when assertActive fails mid-flight", async () => {
    const rxMock = new MockFastbootUsb();
    const rxHandle = rxMock.createTarget();
    rxMock.enqueuePacket("INFOstep1");
    rxMock.enqueuePacket("OKAYdone");
    rxMock.onTransferIn = () => {
      rxHandle.invalidate();
    };
    await assert.rejects(
      readFastbootResponse(rxMock.asUsbDevice(), rxHandle.target, { command: "flash:boot" }),
      /no longer active/,
    );
    assert.equal(rxMock.inCalls, 1);

    const txMock = new MockFastbootUsb();
    const txHandle = txMock.createTarget();
    const rawBlob = new Blob([new Uint8Array(128).fill(0x5a)]);
    const staleBlob = {
      size: rawBlob.size,
      slice: (start?: number, end?: number) => ({
        arrayBuffer: async () => {
          const buffer = await rawBlob.slice(start, end).arrayBuffer();
          txHandle.invalidate();
          return buffer;
        },
      }),
    } as unknown as Blob;
    await assert.rejects(
      streamFastbootBlob({
        device: txMock.asUsbDevice(),
        target: txHandle.target,
        blob: staleBlob,
        totalBytes: rawBlob.size,
      }),
      /no longer active/,
    );
    assert.equal(txMock.outWrites.length, 0);
  });

  it("streams multi-chunk blobs with progress and cancels on AbortSignal", async () => {
    const mock = new MockFastbootUsb();
    const { target } = mock.createTarget();
    const totalBytes = STREAM_CHUNK_BYTES + 4096;
    const payload = new Uint8Array(totalBytes);
    payload[0] = 0x11;
    payload[STREAM_CHUNK_BYTES] = 0x22;
    const progress: TransferProgress[] = [];
    await streamFastbootBlob({
      device: mock.asUsbDevice(),
      target,
      blob: new Blob([payload]),
      totalBytes,
      phase: "Sending boot",
      onProgress: (event) => {
        progress.push(event);
      },
    });
    assert.equal(mock.outWrites.length, 2);
    assert.equal(mock.outWrites[0].byteLength, STREAM_CHUNK_BYTES);
    assert.equal(mock.outWrites[1].byteLength, 4096);
    assert.equal(progress[progress.length - 1]?.percent, 100);

    const abortMock = new MockFastbootUsb();
    const abortHandle = abortMock.createTarget();
    const controller = new AbortController();
    abortMock.onTransferOut = () => {
      controller.abort();
    };
    await assert.rejects(
      streamFastbootBlob({
        device: abortMock.asUsbDevice(), target: abortHandle.target,
        blob: new Blob([payload]), totalBytes, signal: controller.signal,
      }),
      { name: "AbortError" },
    );
    assert.equal(abortMock.outWrites.length, 1);
  });

  it("rejects executeFastbootCommand pre-checks asynchronously without poisoning", async () => {
    const mock = new MockFastbootUsb();
    const abortedHandle = mock.createTarget();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      executeFastbootCommand({
        device: mock.asUsbDevice(), target: abortedHandle.target,
        command: "getvar:all", signal: controller.signal,
      }),
      { name: "AbortError" },
    );
    assert.equal(abortedHandle.isPoisoned(), false);

    const inactiveHandle = mock.createTarget();
    inactiveHandle.invalidate();
    await assert.rejects(
      executeFastbootCommand({
        device: mock.asUsbDevice(), target: inactiveHandle.target, command: "getvar:all",
      }),
      /no longer active/,
    );
    assert.equal(inactiveHandle.isPoisoned(), false);

    const emptyHandle = mock.createTarget();
    await assert.rejects(
      executeFastbootCommand({
        device: mock.asUsbDevice(), target: emptyHandle.target, command: "",
      }),
      /empty/,
    );
    assert.equal(emptyHandle.isPoisoned(), false);
  });

  it("rejects sendFastbootCommand when session invalidates mid-transfer", async () => {
    const mock = new MockFastbootUsb();
    const handle = mock.createTarget();
    mock.onTransferOut = () => {
      handle.invalidate();
    };
    await assert.rejects(
      sendFastbootCommand(mock.asUsbDevice(), handle.target, "getvar:product"),
      /no longer active/,
    );
    assert.equal(mock.outWrites.length, 1);
  });

  it("throws non-NetworkError and poisons on USB IN babble status", async () => {
    const mock = new MockFastbootUsb();
    const handle = mock.createTarget();
    mock.rxQueue.push({ status: "babble" });
    await assert.rejects(
      runFastbootWire(handle.target, () =>
        readFastbootPacket(mock.asUsbDevice(), handle.target)),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.notEqual(error.name, "NetworkError");
        assert.match(error.message, /babble/);
        return true;
      },
    );
    assert.equal(handle.isPoisoned(), true);
  });

  it("rejects unexpected DATA or OKAY response mismatch and poisons", async () => {
    const dataMock = new MockFastbootUsb();
    const dataHandle = dataMock.createTarget();
    dataMock.enqueuePacket("DATA00000400");
    await assert.rejects(
      runFastbootWire(dataHandle.target, () =>
        readFastbootResponse(dataMock.asUsbDevice(), dataHandle.target, {
          command: "getvar:product", expectData: false,
        })),
      /Unexpected Fastboot DATA/,
    );
    assert.equal(dataHandle.isPoisoned(), true);

    const okayMock = new MockFastbootUsb();
    const okayHandle = okayMock.createTarget();
    okayMock.enqueuePacket("OKAYdone");
    await assert.rejects(
      runFastbootWire(okayHandle.target, () =>
        readFastbootResponse(okayMock.asUsbDevice(), okayHandle.target, {
          command: "download:00000400", expectData: true,
        })),
      /Unexpected Fastboot OKAY/,
    );
    assert.equal(okayHandle.isPoisoned(), true);
  });

  it("rejects invalid totalBytes and truncated zero-byte blob slices", async () => {
    const mock = new MockFastbootUsb();
    const { target } = mock.createTarget();
    const blob = new Blob([new Uint8Array(64)]);
    for (const totalBytes of [0, blob.size + 1, 1.5]) {
      await assert.rejects(
        streamFastbootBlob({ device: mock.asUsbDevice(), target, blob, totalBytes }),
        RangeError,
      );
    }

    const truncatedBlob = {
      size: 64,
      slice: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }),
    } as unknown as Blob;
    await assert.rejects(
      streamFastbootBlob({
        device: mock.asUsbDevice(), target, blob: truncatedBlob, totalBytes: 64,
      }),
      /Unexpected end of image blob/,
    );
  });

  it("maps post-abort transferIn rejection to AbortError and preserves other errors", async () => {
    const abortMock = new MockFastbootUsb();
    const abortHandle = abortMock.createTarget();
    const controller = new AbortController();
    abortMock.onTransferIn = () => {
      controller.abort();
      throw new DOMException("Device closed.", "NetworkError");
    };
    await assert.rejects(
      runFastbootWire(abortHandle.target, () =>
        readFastbootPacket(abortMock.asUsbDevice(), abortHandle.target, controller.signal)),
      { name: "AbortError" },
    );
    assert.equal(abortHandle.isPoisoned(), true);

    const errMock = new MockFastbootUsb();
    const errHandle = errMock.createTarget();
    const disconnectError = new DOMException("Device lost.", "NetworkError");
    errMock.onTransferIn = () => {
      throw disconnectError;
    };
    await assert.rejects(
      readFastbootPacket(
        errMock.asUsbDevice(), errHandle.target, new AbortController().signal,
      ),
      (error) => error === disconnectError,
    );
  });
});
