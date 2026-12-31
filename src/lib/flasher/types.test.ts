// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  AdbPacket,
  FastbootResponse,
  PreFlightRecoveryAction,
  RebootTarget,
  SparseHeader,
} from "./types";

function formatDeviceIdentity(
  device: Pick<USBDevice, "manufacturerName" | "productName" | "serialNumber">
): string {
  const vendor = device.manufacturerName ?? "unknown";
  const product = device.productName ?? "unknown";
  const serial = device.serialNumber ?? "none";
  return `${vendor}:${product}:${serial}`;
}

describe("flasher WebUSB and protocol type contracts", () => {
  it("supports EventTarget teardown, readonly filters, and navigator.usb", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let seenFilters: readonly USBDeviceFilter[] = [];
    const target = new EventTarget();
    const stubDevice = {} as USBDevice;
    const mockUsb = Object.assign(target, {
      getDevices: async (): Promise<USBDevice[]> => [],
      requestDevice: async (options: USBDeviceRequestOptions): Promise<USBDevice> => {
        seenFilters = options.filters;
        return stubDevice;
      },
    }) as unknown as USB;

    const asTarget: EventTarget = mockUsb;
    const handler = (ev: USBConnectionEvent): void => {
      events.push(ev.type);
    };
    mockUsb.addEventListener("disconnect", handler, { signal: controller.signal });
    mockUsb.removeEventListener("connect", handler, { capture: true });
    target.dispatchEvent(new Event("disconnect"));
    assert.equal(events.length, 1);
    controller.abort();
    target.dispatchEvent(new Event("disconnect"));

    const filters: readonly USBDeviceFilter[] = [
      { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03 },
    ];
    const emptyNav: Pick<Navigator, "usb"> = {};
    const activeNav: Pick<Navigator, "usb"> = { usb: mockUsb };
    let requested: USBDevice | null = null;
    if (activeNav.usb) {
      requested = await activeNav.usb.requestDevice({ filters });
    }

    assert.equal(asTarget, target);
    assert.deepEqual(events, ["disconnect"]);
    assert.equal(emptyNav.usb, undefined);
    assert.equal(requested, stubDevice);
    assert.equal(seenFilters.length, 1);
  });

  it("narrows nullable WebUSB transfer and string descriptor fields", () => {
    const stalled: USBInTransferResult = { data: null, status: "stall" };
    const populated: USBInTransferResult = {
      data: new DataView(new ArrayBuffer(8)),
      status: "ok",
    };
    const stalledLength = stalled.data === null ? 0 : stalled.data.byteLength;
    const populatedLength =
      populated.data === null ? 0 : populated.data.byteLength;
    const identity = formatDeviceIdentity({
      manufacturerName: null,
      productName: "Bootloader",
      serialNumber: null,
    });

    assert.equal(stalledLength, 0);
    assert.equal(populatedLength, 8);
    assert.equal(identity, "unknown:Bootloader:none");
  });

  it("models flasher protocol and BufferSource transfer contracts", async () => {
    const recovery: PreFlightRecoveryAction = "reboot-bootloader";
    const target: RebootTarget = "sideload-auto-reboot";
    const header: SparseHeader = {
      magic: 0xed26ff3a,
      majorVersion: 1,
      minorVersion: 0,
      fileHeaderSize: 28,
      chunkHeaderSize: 12,
      blockSize: 4096,
      totalBlocks: 64,
      totalChunks: 2,
      imageChecksum: 0,
    };
    const response: FastbootResponse = {
      status: "DATA",
      payload: "00001000",
      dataLength: 4096,
    };
    const packet: AdbPacket = {
      command: 0x4e584e43,
      arg0: 0x01000000,
      arg1: 1024 * 1024,
      data: new Uint8Array([1, 2, 3]),
    };
    const device: Pick<USBDevice, "transferOut"> = {
      transferOut: async (_ep: number, data: BufferSource): Promise<USBOutTransferResult> => ({
        bytesWritten: data.byteLength,
        status: "ok",
      }),
    };
    const fullOut = await device.transferOut(1, packet.data);
    const sliceOut = await device.transferOut(1, packet.data.subarray(0, 2));
    const inbound: USBInTransferResult = { data: new DataView(new ArrayBuffer(4)), status: "ok" };
    assert.ok(inbound.data !== null);
    const view = new Uint8Array(
      inbound.data.buffer,
      inbound.data.byteOffset,
      inbound.data.byteLength
    );
    const source: BufferSource = view;
    const echoed = await device.transferOut(1, source);
    const blob = new Blob([view]);
    const packetData: AdbPacket["data"] = view;

    assert.equal(recovery, "reboot-bootloader");
    assert.equal(target, "sideload-auto-reboot");
    assert.equal(header.magic, 0xed26ff3a);
    assert.equal(response.dataLength, 4096);
    assert.equal(fullOut.bytesWritten, 3);
    assert.equal(sliceOut.bytesWritten, 2);
    assert.equal(echoed.bytesWritten, 4);
    assert.equal(blob.size, 4);
    assert.equal(packetData.byteLength, 4);
  });
});
