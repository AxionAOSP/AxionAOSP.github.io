// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_EMPTY_WRITES, MAX_IGNORED_PACKETS, type AdbStreamHandle } from "./adbHelpers";
import { ADB_COMMAND, SIDELOAD_BLOCK_SIZE } from "./adbProtocol";
import {
  MAX_SIDELOAD_QUEUE_BYTES,
  runAdbSideload,
  type AdbSideloadStreamIo,
} from "./adbSideload";
import type { AdbPacket, TransferProgress } from "./types";
import { EMPTY_BYTES, assertNotAborted } from "./usbDevice";

const { OKAY, CLSE, WRTE, OPEN } = ADB_COMMAND;
const textEncoder = new TextEncoder();
const DEFAULT_BLOB = new Blob([new Uint8Array(SIDELOAD_BLOCK_SIZE + 16)]);

function encodeText(value: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(value);
}

class MockSideloadIo implements AdbSideloadStreamIo {
  readonly maxData: number;
  readonly rxQueue: AdbPacket[] = [];
  readonly writes: Uint8Array<ArrayBuffer>[] = [];
  readonly openedDestinations: string[] = [];
  okayCount = 0;
  closedCount = 0;

  constructor(
    private readonly options: {
      maxData?: number;
      onWrite?: (io: MockSideloadIo) => void;
    } = {},
  ) {
    this.maxData = options.maxData ?? 32768;
  }

  enqueue(command: number, data: Uint8Array<ArrayBuffer> = EMPTY_BYTES): void {
    this.rxQueue.push({ command, arg0: 20, arg1: 1, data });
  }

  async openStream(destination: string, signal?: AbortSignal): Promise<AdbStreamHandle> {
    assertNotAborted(signal);
    this.openedDestinations.push(destination);
    return { localId: 1, remoteId: 20 };
  }

  async readStreamPacket(localId: number, remoteId: number, signal?: AbortSignal) {
    assertNotAborted(signal);
    assert.deepEqual([localId, remoteId], [1, 20]);
    const next = this.rxQueue.shift();
    if (!next) {
      throw new Error("Mock sideload queue exhausted.");
    }
    return next;
  }

  async sendCommand(
    command: number,
    localId: number,
    remoteId: number,
    signal?: AbortSignal,
    data?: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    assertNotAborted(signal);
    assert.deepEqual([localId, remoteId], [1, 20]);
    if (command === OKAY) {
      this.okayCount += 1;
    } else if (command === WRTE) {
      this.writes.push(data ? data.slice() : EMPTY_BYTES);
      this.options.onWrite?.(this);
    }
  }

  async closeStreamQuietly(): Promise<void> {
    this.closedCount += 1;
  }
}

describe("adbSideload", () => {
  it("sideloads multi-block blobs, acks WRTEs, and drains DONEDONE before CLSE", async () => {
    const totalBytes = SIDELOAD_BLOCK_SIZE + 4464;
    const payload = new Uint8Array(totalBytes).map((val, idx) => (val + idx) & 0xff);
    const io = new MockSideloadIo({
      maxData: 32768,
      onWrite: (mockIo) => {
        if (mockIo.writes.length === 3) {
          mockIo.enqueue(WRTE, encodeText("DONEDONE"));
          mockIo.enqueue(CLSE);
          return;
        }
        mockIo.enqueue(OKAY);
        if (mockIo.writes.length === 2) {
          mockIo.enqueue(WRTE, encodeText("00000001"));
        }
      },
    });
    io.enqueue(WRTE, encodeText("00000000"));
    const events: TransferProgress[] = [];
    await runAdbSideload(io, new Blob([payload]), (progress) => events.push(progress));
    const last = events.at(-1);
    assert.deepEqual(io.openedDestinations, [`sideload-host:${totalBytes}:${SIDELOAD_BLOCK_SIZE}`]);
    assert.deepEqual(new Uint8Array(Buffer.concat(io.writes)), payload);
    assert.deepEqual([io.okayCount, io.closedCount, last?.percent], [3, 1, 100]);
    assert.equal(last?.phase, "Sideloading OTA package");
    assert.equal(last?.transferredBytes, totalBytes);
    assert.ok((last?.bytesPerSecond ?? 0) > 0);
  });

  it("handles fragmented commands, empty WRTEs, and repeated out-of-order blocks", async () => {
    const payload = new Uint8Array(SIDELOAD_BLOCK_SIZE + 16).map((val, idx) => (val + idx) & 0xff);
    const block0 = payload.subarray(0, SIDELOAD_BLOCK_SIZE);
    const block1 = payload.subarray(SIDELOAD_BLOCK_SIZE);
    const io = new MockSideloadIo({
      maxData: SIDELOAD_BLOCK_SIZE,
      onWrite: (mockIo) => {
        mockIo.enqueue(OKAY);
        if (mockIo.writes.length === 1) {
          mockIo.enqueue(WRTE, encodeText("00000000"));
        }
        if (mockIo.writes.length === 2) {
          mockIo.enqueue(WRTE, encodeText("00000001"));
        }
        if (mockIo.writes.length === 3) {
          mockIo.enqueue(WRTE, encodeText("DONE"));
          mockIo.enqueue(WRTE, EMPTY_BYTES);
          mockIo.enqueue(WRTE, encodeText("DONE"));
        }
      },
    });
    io.enqueue(WRTE, encodeText("0000"));
    io.enqueue(WRTE, encodeText("0001"));
    const events: TransferProgress[] = [];
    await runAdbSideload(io, new Blob([payload]), (progress) => events.push(progress));
    assert.deepEqual(io.writes, [block1, block0, block1]);
    assert.deepEqual([io.okayCount, io.closedCount, events.at(-1)?.percent], [7, 1, 100]);
    assert.ok((events.at(-1)?.xferMultiplier ?? 0) > 1);
  });

  it("rejects empty blob, invalid maxData, FAILFAIL, bad block, and queue overflow", async () => {
    const emptyIo = new MockSideloadIo();
    await assert.rejects(runAdbSideload(emptyIo, new Blob([])), /empty OTA/);
    assert.equal(emptyIo.openedDestinations.length, 0);
    for (const maxData of [0, -1, Number.NaN]) {
      const badIo = new MockSideloadIo({ maxData });
      badIo.enqueue(WRTE, encodeText("00000000"));
      await assert.rejects(runAdbSideload(badIo, DEFAULT_BLOB), /Invalid ADB maxData/);
      assert.equal(badIo.closedCount, 1);
    }
    const cases: ReadonlyArray<[Array<[number, Uint8Array<ArrayBuffer>?]>, RegExp]> = [
      [[[WRTE, encodeText("FAILFAIL")], [CLSE]], /FAILFAIL/],
      [[[WRTE, encodeText("00000002")]], /out-of-range block 2/],
      [[[WRTE, new Uint8Array(MAX_SIDELOAD_QUEUE_BYTES + 1)]], /queue exceeded/],
      [[[OPEN]], /Unexpected ADB sideload command/],
      [[[CLSE]], /closed.*unexpectedly/],
    ];
    for (const [packets, pattern] of cases) {
      const io = new MockSideloadIo();
      for (const [cmd, data] of packets) {
        io.enqueue(cmd, data);
      }
      await assert.rejects(runAdbSideload(io, DEFAULT_BLOB), pattern);
      assert.equal(io.closedCount, 1);
    }
  });

  it("rejects empty WRTE limit, closed blocks, truncated reads, and post-CLSE", async () => {
    const emptyWritesIo = new MockSideloadIo();
    for (let i = 0; i <= MAX_EMPTY_WRITES; i += 1) {
      emptyWritesIo.enqueue(WRTE, EMPTY_BYTES);
    }
    await assert.rejects(runAdbSideload(emptyWritesIo, DEFAULT_BLOB), /empty WRTE/);
    const events: TransferProgress[] = [];
    const failCloseIo = new MockSideloadIo({
      onWrite: (io) => {
        io.enqueue(WRTE, encodeText("FAILFAIL"));
        io.enqueue(CLSE);
      },
    });
    failCloseIo.enqueue(WRTE, encodeText("00000000"));
    await assert.rejects(
      runAdbSideload(failCloseIo, DEFAULT_BLOB, (p) => events.push(p)),
      /FAILFAIL/,
    );
    assert.equal(events.length, 0);
    const closedBlockIo = new MockSideloadIo({
      onWrite: (io) => {
        io.enqueue(WRTE, encodeText("00000001"));
        io.enqueue(CLSE);
      },
    });
    closedBlockIo.enqueue(WRTE, encodeText("00000000"));
    await assert.rejects(runAdbSideload(closedBlockIo, DEFAULT_BLOB), /closed.*unexpectedly/);
    const truncatedBlob = {
      size: SIDELOAD_BLOCK_SIZE,
      slice: () => new Blob([new Uint8Array(8)]),
    } as unknown as Blob;
    const truncatedIo = new MockSideloadIo();
    truncatedIo.enqueue(WRTE, encodeText("00000000"));
    await assert.rejects(runAdbSideload(truncatedIo, truncatedBlob), /read 8\/65536/);
    const lateIo = new MockSideloadIo({
      maxData: SIDELOAD_BLOCK_SIZE,
      onWrite: (io) => {
        io.enqueue(OKAY);
        io.enqueue(OKAY);
        io.enqueue(WRTE, encodeText("DONEDONE"));
      },
    });
    lateIo.enqueue(WRTE, encodeText("00000000"));
    await runAdbSideload(lateIo, new Blob([new Uint8Array(SIDELOAD_BLOCK_SIZE)]));
    const floodIo = new MockSideloadIo();
    for (let i = 0; i <= MAX_IGNORED_PACKETS; i += 1) {
      floodIo.enqueue(OKAY);
    }
    await assert.rejects(runAdbSideload(floodIo, DEFAULT_BLOB), /OKAY packet limit/);
  });

  it("rejects abort even when DONEDONE is already buffered", async () => {
    const controller = new AbortController();
    const events: TransferProgress[] = [];
    const abortIo = new MockSideloadIo({
      maxData: SIDELOAD_BLOCK_SIZE,
      onWrite: (io) => {
        io.enqueue(WRTE, encodeText("DONEDONE"));
        io.enqueue(OKAY);
      },
    });
    abortIo.enqueue(WRTE, encodeText("00000000"));
    const onProgress = (p: TransferProgress): void => {
      events.push(p);
      controller.abort();
    };
    const oneBlock = new Blob([new Uint8Array(SIDELOAD_BLOCK_SIZE)]);
    await assert.rejects(
      runAdbSideload(abortIo, oneBlock, onProgress, controller.signal), /cancelled/i,
    );
    assert.ok(events.every((event) => event.percent < 100));
    assert.equal(abortIo.closedCount, 1);
  });

  it("compacts reused queue and enforces cap across 1-byte WRTE chunks", async () => {
    const compactIo = new MockSideloadIo({
      maxData: SIDELOAD_BLOCK_SIZE,
      onWrite: (io) => {
        if (io.writes.length === 1) {
          io.enqueue(WRTE, encodeText("0001" + "DONEDONE" + "x".repeat(41)));
        }
        io.enqueue(OKAY);
      },
    });
    compactIo.enqueue(WRTE, encodeText("00000000" + "0000"));
    await runAdbSideload(compactIo, DEFAULT_BLOB);
    assert.equal(compactIo.writes.length, 2);
    assert.equal(compactIo.closedCount, 1);

    const overflowIo = new MockSideloadIo({
      maxData: SIDELOAD_BLOCK_SIZE,
      onWrite: (io) => {
        const oneByte = new Uint8Array([0x41]);
        for (let i = 0; i <= MAX_SIDELOAD_QUEUE_BYTES; i += 1) {
          io.enqueue(WRTE, oneByte);
        }
      },
    });
    overflowIo.enqueue(WRTE, encodeText("00000000"));
    await assert.rejects(runAdbSideload(overflowIo, DEFAULT_BLOB), /queue exceeded/);
    assert.equal(overflowIo.closedCount, 1);
  });
});
