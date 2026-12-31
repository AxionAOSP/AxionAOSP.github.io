// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADB_HEADER_BYTES,
  createAdbReadBuffer,
  readAdbFrame,
  readAdbStreamPacket,
  writeAdbFrame,
  type AdbFrameIoTarget,
} from "./adbFrameIo";
import { ADB_COMMAND, encodeAdbPacket } from "./adbProtocol";
import type { AdbPacket } from "./types";
import { EMPTY_BYTES, type BulkInterfaceInfo } from "./usbDevice";

const { AUTH, CLSE, CNXN, OKAY, OPEN, WRTE } = ADB_COMMAND;
const textEncoder = new TextEncoder();

interface MockUsbOptions {
  outPacketSize?: number;
  zlpStatus?: USBOutTransferResult["status"];
  onTransferOut?: (callIndex: number) => USBOutTransferResult | void;
  onTransferIn?: (callIndex: number, length: number) => void;
}

class MockUsbDevice {
  readonly outTransfers: Uint8Array[] = [];
  readonly rxQueue: Array<Uint8Array<ArrayBuffer> | Error> = [];
  readonly clearedHalts: string[] = [];
  readonly inLengths: number[] = [];
  inCalls = 0;
  private outCalls = 0;

  constructor(private readonly options: MockUsbOptions = {}) {}

  createTarget(maxData = 4096): { target: AdbFrameIoTarget; isCorrupted: () => boolean } {
    let corrupted = false;
    const iface: BulkInterfaceInfo = {
      configurationValue: 1,
      interfaceNumber: 0,
      alternateSetting: 0,
      inEndpoint: 1,
      outEndpoint: 2,
      inPacketSize: 512,
      outPacketSize: this.options.outPacketSize ?? 64,
    };
    const target: AdbFrameIoTarget = {
      iface,
      maxData,
      markCorrupted: () => {
        corrupted = true;
      },
      readBuffer: createAdbReadBuffer(),
    };
    return { target, isCorrupted: () => corrupted };
  }

  asUsbDevice(): USBDevice {
    return this as unknown as USBDevice;
  }

  enqueuePacket(
    command: number,
    arg0: number,
    arg1: number,
    data: Uint8Array<ArrayBuffer> = EMPTY_BYTES,
  ): void {
    const encoded = encodeAdbPacket({ command, arg0, arg1, data });
    this.rxQueue.push(encoded.header);
    if (encoded.payload.byteLength > 0) {
      this.rxQueue.push(encoded.payload);
    }
  }

  async transferOut(endpoint: number, data: BufferSource): Promise<USBOutTransferResult> {
    assert.equal(endpoint, 2);
    const view = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = view.slice();
    this.outTransfers.push(copy);
    const callIndex = this.outCalls;
    this.outCalls += 1;
    const override = this.options.onTransferOut?.(callIndex);
    if (override) {
      return override;
    }
    if (copy.byteLength === 0) {
      return { bytesWritten: 0, status: this.options.zlpStatus ?? "ok" };
    }
    return { bytesWritten: copy.byteLength, status: "ok" };
  }

  async transferIn(endpoint: number, length: number): Promise<USBInTransferResult> {
    assert.equal(endpoint, 1);
    assert.ok(length > 0);
    this.inLengths.push(length);
    const callIndex = this.inCalls;
    this.inCalls += 1;
    this.options.onTransferIn?.(callIndex, length);
    const next = this.rxQueue.shift();
    if (next instanceof Error) {
      throw next;
    }
    if (!next) {
      return { data: null, status: "ok" };
    }
    return {
      data: new DataView(next.buffer, next.byteOffset, next.byteLength),
      status: "ok",
    };
  }

  async clearHalt(direction: "in" | "out", endpointNumber: number): Promise<void> {
    this.clearedHalts.push(`${direction}:${endpointNumber}`);
  }
}

function makePacket(
  command: number,
  arg0: number,
  arg1: number,
  data: Uint8Array<ArrayBuffer> = EMPTY_BYTES,
): AdbPacket {
  return { command, arg0, arg1, data };
}

describe("adbFrameIo", () => {
  it("rejects payloads above maxData before touching USB without corrupting", async () => {
    const mock = new MockUsbDevice();
    const { target, isCorrupted } = mock.createTarget(2048);
    const oversized = makePacket(WRTE, 1, 2, new Uint8Array(2049));

    await assert.rejects(
      writeAdbFrame(mock.asUsbDevice(), target, oversized),
      RangeError,
    );
    assert.equal(mock.outTransfers.length, 0);
    assert.equal(isCorrupted(), false);
  });

  it("writes aligned payload with terminating ZLP and skips ZLP otherwise", async () => {
    const mock = new MockUsbDevice({ outPacketSize: 64 });
    const { target, isCorrupted } = mock.createTarget(4096);

    await writeAdbFrame(mock.asUsbDevice(), target, makePacket(WRTE, 1, 2, new Uint8Array(64)));
    await writeAdbFrame(mock.asUsbDevice(), target, makePacket(WRTE, 1, 2, new Uint8Array(65)));
    await writeAdbFrame(mock.asUsbDevice(), target, makePacket(OKAY, 1, 2, EMPTY_BYTES));

    assert.deepEqual(
      mock.outTransfers.map((chunk) => chunk.byteLength),
      [ADB_HEADER_BYTES, 64, 0, ADB_HEADER_BYTES, 65, ADB_HEADER_BYTES],
    );
    assert.equal(isCorrupted(), false);
  });

  it("corrupts target on ZLP stall after clearing halt and on mid-packet abort", async () => {
    const stallMock = new MockUsbDevice({ outPacketSize: 64, zlpStatus: "stall" });
    const stallState = stallMock.createTarget(4096);
    const aligned = makePacket(WRTE, 1, 2, new Uint8Array(64));
    await assert.rejects(
      writeAdbFrame(stallMock.asUsbDevice(), stallState.target, aligned),
      /stall.*ZLP/,
    );
    assert.equal(stallState.isCorrupted(), true);
    assert.deepEqual(stallMock.clearedHalts, ["out:2"]);

    const controller = new AbortController();
    const abortMock = new MockUsbDevice({
      onTransferOut: (callIndex) => {
        if (callIndex === 0) {
          controller.abort();
        }
      },
    });
    const abortState = abortMock.createTarget(4096);
    await assert.rejects(
      writeAdbFrame(
        abortMock.asUsbDevice(),
        abortState.target,
        makePacket(WRTE, 1, 2, new Uint8Array(16)),
        controller.signal,
      ),
      /abort/i,
    );
    assert.equal(abortState.isCorrupted(), true);

    const zlpController = new AbortController();
    const zlpAbortMock = new MockUsbDevice({
      outPacketSize: 64,
      onTransferOut: (callIndex) => {
        if (callIndex === 2) {
          zlpController.abort();
          throw new Error("device closed");
        }
      },
    });
    const zlpAbortState = zlpAbortMock.createTarget(4096);
    await assert.rejects(
      writeAdbFrame(
        zlpAbortMock.asUsbDevice(), zlpAbortState.target, aligned, zlpController.signal,
      ),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    assert.equal(zlpAbortMock.outTransfers.length, 3);
    assert.equal(zlpAbortState.isCorrupted(), true);
  });

  it("rejects oversized IN chunks and maps post-abort transferIn rejections", async () => {
    const oversizedMock = new MockUsbDevice();
    oversizedMock.rxQueue.push(new Uint8Array(513));
    const oversizedState = oversizedMock.createTarget(4096);
    await assert.rejects(
      readAdbFrame(oversizedMock.asUsbDevice(), oversizedState.target),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("returned 513 bytes") &&
        error.message.includes("max 512"),
    );
    assert.equal(oversizedState.isCorrupted(), true);
    assert.deepEqual(
      [oversizedState.target.readBuffer.data.byteLength, oversizedState.target.readBuffer.offset],
      [0, 0],
    );

    const controller = new AbortController();
    const abortMock = new MockUsbDevice({
      onTransferIn: () => {
        controller.abort();
        throw new Error("device closed");
      },
    });
    const abortState = abortMock.createTarget(4096);
    await assert.rejects(
      readAdbFrame(abortMock.asUsbDevice(), abortState.target, controller.signal),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    assert.equal(abortState.isCorrupted(), true);
    assert.deepEqual(
      [abortState.target.readBuffer.data.byteLength, abortState.target.readBuffer.offset],
      [0, 0],
    );
  });

  it("reads valid header and payload frames without corrupting", async () => {
    const mock = new MockUsbDevice();
    const { target, isCorrupted } = mock.createTarget(4096);
    const payload = textEncoder.encode("hello-adb");
    mock.enqueuePacket(WRTE, 7, 3, payload);
    mock.enqueuePacket(OKAY, 7, 3, EMPTY_BYTES);

    const first = await readAdbFrame(mock.asUsbDevice(), target);
    const second = await readAdbFrame(mock.asUsbDevice(), target);

    assert.equal(first.command, WRTE);
    assert.equal(first.arg0, 7);
    assert.equal(first.arg1, 3);
    assert.deepEqual(first.data, payload);
    assert.equal(second.command, OKAY);
    assert.equal(second.data.byteLength, 0);
    assert.equal(isCorrupted(), false);
  });

  it("corrupts target on invalid header magic and oversized dataLength", async () => {
    const magicMock = new MockUsbDevice();
    const magicState = magicMock.createTarget(4096);
    magicMock.rxQueue.push(new Uint8Array(ADB_HEADER_BYTES).fill(0xff));
    await assert.rejects(
      readAdbFrame(magicMock.asUsbDevice(), magicState.target),
      /Invalid ADB header magic/,
    );
    assert.equal(magicState.isCorrupted(), true);

    const oversizeMock = new MockUsbDevice();
    const oversizeState = oversizeMock.createTarget(16);
    oversizeMock.enqueuePacket(WRTE, 4, 2, new Uint8Array(32));
    await assert.rejects(
      readAdbFrame(oversizeMock.asUsbDevice(), oversizeState.target),
      /exceeds max 16/,
    );
    assert.equal(oversizeState.isCorrupted(), true);
  });

  it("corrupts target on truncated payload reads and checksum mismatch", async () => {
    const truncMock = new MockUsbDevice();
    const truncState = truncMock.createTarget(4096);
    const encoded = encodeAdbPacket(makePacket(WRTE, 5, 1, textEncoder.encode("payload")));
    truncMock.rxQueue.push(encoded.header, encoded.payload.subarray(0, 3));
    await assert.rejects(
      readAdbFrame(truncMock.asUsbDevice(), truncState.target),
      /stopped responding/,
    );
    assert.equal(truncState.isCorrupted(), true);

    const crcMock = new MockUsbDevice();
    const crcState = crcMock.createTarget(4096);
    const corrupt = encodeAdbPacket(makePacket(WRTE, 5, 1, textEncoder.encode("payload")));
    corrupt.payload[0] ^= 0xff;
    crcMock.rxQueue.push(corrupt.header, corrupt.payload);
    await assert.rejects(
      readAdbFrame(crcMock.asUsbDevice(), crcState.target),
      /checksum mismatch/,
    );
    assert.equal(crcState.isCorrupted(), true);
  });

  it("ignores unrelated stream packets up to maxIgnored and accepts matching CLSE", async () => {
    const mock = new MockUsbDevice();
    const { target, isCorrupted } = mock.createTarget(4096);
    mock.enqueuePacket(CNXN, 1, 999);
    mock.enqueuePacket(WRTE, 88, 12, textEncoder.encode("other-remote"));
    mock.enqueuePacket(WRTE, 20, 12, textEncoder.encode("match"));
    mock.enqueuePacket(CLSE, 0, 12);

    const dataPacket = await readAdbStreamPacket(mock.asUsbDevice(), target, {
      localId: 12,
      remoteId: 20,
      maxIgnored: 2,
    });
    const closePacket = await readAdbStreamPacket(mock.asUsbDevice(), target, {
      localId: 12,
      remoteId: 20,
      maxIgnored: 0,
    });
    mock.enqueuePacket(OKAY, 44, 12);
    const openReply = await readAdbStreamPacket(mock.asUsbDevice(), target, {
      localId: 12,
      remoteId: 0,
      maxIgnored: 0,
    });

    assert.equal(dataPacket.command, WRTE);
    assert.deepEqual(dataPacket.data, textEncoder.encode("match"));
    assert.equal(closePacket.command, CLSE);
    assert.equal(closePacket.arg0, 0);
    assert.equal(openReply.arg0, 44);
    assert.equal(isCorrupted(), false);
  });

  it("rejects when unrelated stream packets exceed maxIgnored", async () => {
    const mock = new MockUsbDevice();
    const { target } = mock.createTarget(4096);
    mock.enqueuePacket(WRTE, 9, 99, textEncoder.encode("x"));
    mock.enqueuePacket(WRTE, 9, 99, textEncoder.encode("y"));
    mock.enqueuePacket(WRTE, 9, 99, textEncoder.encode("z"));

    await assert.rejects(
      readAdbStreamPacket(mock.asUsbDevice(), target, {
        localId: 12,
        remoteId: 20,
        maxIgnored: 2,
      }),
      /too many unrelated packets/,
    );
  });

  it("reads packet-aligned IN transfers, splits coalesced frames, and accepts zero dataCrc32",
    async () => {
      const mock = new MockUsbDevice();
      const { target, isCorrupted } = mock.createTarget(4096);
      const p1 = encodeAdbPacket(makePacket(WRTE, 7, 3, textEncoder.encode("hello-world")));
      new DataView(p1.header.buffer).setUint32(16, 0, true);
      const p2 = encodeAdbPacket(makePacket(OKAY, 7, 3, EMPTY_BYTES));
      const p3 = encodeAdbPacket(makePacket(WRTE, 7, 3, textEncoder.encode("tail")));
      const coalesced = new Uint8Array(69);
      coalesced.set(p1.header, 0);
      coalesced.set(p1.payload, 24);
      coalesced.set(p2.header, 35);
      coalesced.set(p3.header.subarray(0, 10), 59);
      const remainder = new Uint8Array(18);
      remainder.set(p3.header.subarray(10), 0);
      remainder.set(p3.payload, 14);
      mock.rxQueue.push(coalesced, remainder);
      const [f1, f2, f3] = [
        await readAdbFrame(mock.asUsbDevice(), target),
        await readAdbFrame(mock.asUsbDevice(), target),
        await readAdbFrame(mock.asUsbDevice(), target),
      ];
      const dec = new TextDecoder();
      assert.deepEqual(mock.inLengths, [512, 512]);
      assert.deepEqual([dec.decode(f1.data), f2.command, dec.decode(f3.data), isCorrupted()],
        ["hello-world", OKAY, "tail", false]);
    });

  it("ignores control frames and accepts CLSE with any arg0 while opening", async () => {
    const mock = new MockUsbDevice();
    const { target, isCorrupted } = mock.createTarget(4096);
    mock.enqueuePacket(CNXN, 4096, 12);
    mock.enqueuePacket(AUTH, 1, 12);
    mock.enqueuePacket(OPEN, 5, 12);
    mock.enqueuePacket(OKAY, 0, 12);
    mock.enqueuePacket(WRTE, 44, 12, textEncoder.encode("early"));
    mock.enqueuePacket(CLSE, 44, 12);
    mock.enqueuePacket(CLSE, 0, 12);

    const refusedArg = await readAdbStreamPacket(mock.asUsbDevice(), target, {
      localId: 12, remoteId: 0, maxIgnored: 5,
    });
    const refusedZero = await readAdbStreamPacket(mock.asUsbDevice(), target, {
      localId: 12, remoteId: 0, maxIgnored: 0,
    });
    assert.deepEqual([refusedArg.command, refusedArg.arg0], [CLSE, 44]);
    assert.deepEqual([refusedZero.command, refusedZero.arg0], [CLSE, 0]);
    mock.enqueuePacket(CNXN, 4096, 12);
    mock.enqueuePacket(AUTH, 1, 12);
    mock.enqueuePacket(OPEN, 5, 12);
    mock.enqueuePacket(OKAY, 44, 12);
    const opened = await readAdbStreamPacket(mock.asUsbDevice(), target, {
      localId: 12, remoteId: 0, maxIgnored: 3,
    });
    assert.deepEqual([opened.command, opened.arg0, isCorrupted()], [OKAY, 44, false]);
  });

  it("rejects invalid stream options, maxData, and aborted signals before USB I/O", async () => {
    const mock = new MockUsbDevice();
    const { target, isCorrupted } = mock.createTarget(4096);
    const badLocalIds = [0, -1, 1.5, Number.NaN, 0x1_0000_0000];
    for (const localId of badLocalIds) {
      await assert.rejects(
        readAdbStreamPacket(mock.asUsbDevice(), target, { localId, remoteId: 0 }),
        RangeError,
      );
    }
    const badRemoteIds = [-1, 1.5, Number.NaN, 0x1_0000_0000];
    for (const remoteId of badRemoteIds) {
      await assert.rejects(
        readAdbStreamPacket(mock.asUsbDevice(), target, { localId: 1, remoteId }),
        RangeError,
      );
    }
    for (const maxIgnored of [-1, 1.5, Number.NaN]) {
      await assert.rejects(
        readAdbStreamPacket(mock.asUsbDevice(), target, { localId: 1, remoteId: 0, maxIgnored }),
        RangeError,
      );
    }
    const badTarget = mock.createTarget(-1);
    await assert.rejects(
      readAdbStreamPacket(mock.asUsbDevice(), badTarget.target, { localId: 1, remoteId: 0 }),
      RangeError,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      readAdbStreamPacket(mock.asUsbDevice(), target, {
        localId: 1,
        remoteId: 0,
        signal: controller.signal,
      }),
      /abort/i,
    );
    assert.equal(mock.inCalls, 0);
    assert.equal(isCorrupted(), false);
    assert.equal(badTarget.isCorrupted(), false);
  });
});
