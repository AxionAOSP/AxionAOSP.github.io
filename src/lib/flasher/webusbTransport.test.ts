// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADB_AUTH_TYPE, ADB_COMMAND, ADB_USB_FILTER, ADB_VERSION, decodeAdbHeader, encodeAdbPacket,
} from "./adbProtocol";
import { FASTBOOT_USB_FILTER } from "./fastbootProtocol";
import { EMPTY_BYTES } from "./usbDevice";
import {
  UsbInterfaceClaimError, connectAuthorizedUsbDevice, forgetUsbDevice, getWebUsbUnsupportedReason,
  isWebUsbSupported, reconnectAuthorizedUsbDevice, requestAndConnectUsbDevice,
} from "./webusbTransport";

type DeviceFlavor = "normal" | "userspace" | "fail" | "hang" | "auth" | "claim-fail";
type EnvCase = [USB | null | undefined, boolean, string | null, boolean, RegExp];
const FB = FASTBOOT_USB_FILTER.protocolCode;
const ADB = ADB_USB_FILTER.protocolCode;
const { CNXN, AUTH, OPEN, OKAY, CLSE } = ADB_COMMAND;
const enc = new TextEncoder();
const dec = new TextDecoder();
const asUsb = (dev: MockUsbDevice) => dev as unknown as USBDevice;
const assertAbort = (op: Promise<unknown>) =>
  assert.rejects(op, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
class MockUsbBus {
  devices: USBDevice[] = [];
  requestedFilters: USBDeviceFilter[][] = [];
  getDevicesCalls = 0;
  readonly listeners = new Set<(event: USBConnectionEvent) => void>();
  requestImpl: () => Promise<USBDevice> = async () => {
    throw new DOMException("No device selected.", "NotFoundError");
  };
  pick = (device: MockUsbDevice) => (this.requestImpl = async () => asUsb(device));
  setDevices = (...devs: MockUsbDevice[]) => (this.devices = devs.map(asUsb));
  async getDevices() {
    this.getDevicesCalls += 1;
    return this.devices;
  }
  async requestDevice(options: USBDeviceRequestOptions) {
    this.requestedFilters.push([...options.filters]);
    return this.requestImpl();
  }
  addEventListener(type: string, fn: (event: USBConnectionEvent) => void) {
    if (type === "disconnect") this.listeners.add(fn);
  }
  removeEventListener(type: string, fn: (event: USBConnectionEvent) => void) {
    if (type === "disconnect") this.listeners.delete(fn);
  }
  emitDisconnect(device: MockUsbDevice) {
    for (const fn of [...this.listeners]) fn({ device: asUsb(device) } as USBConnectionEvent);
  }
}
async function withUsbEnv(
  usb: USB | null | undefined, secure: boolean, ua: string | null, run: () => Promise<void>
): Promise<void> {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const savedSec = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  Object.defineProperty(globalThis, "navigator", {
    value: ua === null ? undefined : { usb, userAgent: ua },
    configurable: true,
  });
  Object.defineProperty(globalThis, "isSecureContext", { value: secure, configurable: true });
  try {
    await run();
  } finally {
    if (savedNav) Object.defineProperty(globalThis, "navigator", savedNav);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (savedSec) Object.defineProperty(globalThis, "isSecureContext", savedSec);
    else Reflect.deleteProperty(globalThis, "isSecureContext");
  }
}
const withBus = (run: (bus: MockUsbBus) => Promise<void>) => {
  const bus = new MockUsbBus();
  return withUsbEnv(bus as unknown as USB, true, "Chrome/130", async () => {
    await run(bus);
    assert.equal(bus.listeners.size, 0);
  });
};
async function withImmediateTimers(run: () => Promise<void>): Promise<void> {
  const savedSetTimeout = globalThis.setTimeout;
  const fake = (cb: () => void) => (queueMicrotask(cb), 0);
  globalThis.setTimeout = fake as unknown as typeof setTimeout;
  try {
    await run();
  } finally {
    globalThis.setTimeout = savedSetTimeout;
  }
}
class MockUsbDevice {
  readonly configuration: USBConfiguration;
  readonly configurations: readonly USBConfiguration[] = [];
  readonly ops: string[] = [];
  readonly closed = Promise.withResolvers<void>();
  readonly entered = Promise.withResolvers<void>();
  readonly gate = Promise.withResolvers<void>();
  readonly clearHalt = async () => undefined;
  opened = false;
  forgetCalls = 0;
  forgetError: Error | null = null;
  forget: (() => Promise<void>) | undefined;
  private readonly rx: Uint8Array<ArrayBuffer>[] = [];
  private readonly ifaceEntries: Array<{ claimed: boolean }>;
  private proto: number;
  private paused = false;
  private skipPayload = false;
  private authStep = 0;
  constructor(private readonly protocols: readonly number[] = [FB], private readonly label = "",
    private readonly flavor: DeviceFlavor = "normal") {
    this.proto = protocols[0] ?? -1;
    const endpoints = [1, 2].map((n) => ({
      endpointNumber: n, direction: n === 1 ? "in" : "out", type: "bulk", packetSize: 512,
    }));
    const interfaces = protocols.map((interfaceProtocol, interfaceNumber) => {
      const alt = {
        alternateSetting: 0,
        interfaceClass: 0xff,
        interfaceSubclass: 0x42,
        interfaceProtocol,
        endpoints,
      };
      return { interfaceNumber, alternate: alt, alternates: [alt], claimed: false };
    });
    this.ifaceEntries = interfaces;
    this.configuration = { configurationValue: 1, interfaces } as unknown as USBConfiguration;
    this.forget = async () => {
      this.forgetCalls += 1;
      this.ops.push("forget");
      if (this.forgetError) throw this.forgetError;
    };
  }
  async open() {
    this.opened = true;
    this.ops.push("open");
  }
  async close() {
    this.opened = false;
    this.ops.push("close");
    this.closed.resolve();
  }
  async claimInterface(index: number) {
    if (this.flavor === "claim-fail") {
      this.ops.push(`claim-fail:${index}`);
      throw new DOMException("Unable to claim interface.", "NetworkError");
    }
    this.proto = this.protocols[index] ?? -1;
    this.ops.push(`claim:${index}`);
  }
  releaseInterface = async (index: number) => void this.ops.push(`release:${index}`);
  markClaimed(index: number) {
    if (this.ifaceEntries[index]) this.ifaceEntries[index].claimed = true;
  }
  private pushAdb(command: number, arg0: number, arg1: number, data = EMPTY_BYTES) {
    const out = encodeAdbPacket({ command, arg0, arg1, data });
    this.rx.push(...(out.payload.byteLength > 0 ? [out.header, out.payload] : [out.header]));
  }
  private handleAdb(bytes: Uint8Array) {
    if (bytes.byteLength === 0 || this.skipPayload) {
      this.skipPayload = bytes.byteLength === 0 ? this.skipPayload : false;
      return;
    }
    const hdr = decodeAdbHeader(bytes);
    this.skipPayload = hdr.dataLength > 0;
    const needAuth = (hdr.command === CNXN && this.flavor === "auth") ||
      (hdr.command === AUTH && this.authStep === 1);
    if (needAuth) {
      this.authStep += 1;
      this.pushAdb(AUTH, ADB_AUTH_TYPE.TOKEN, 0, new Uint8Array(20).fill(this.authStep));
    } else if (hdr.command === CNXN || hdr.command === AUTH) {
      this.pushAdb(CNXN, ADB_VERSION, 4096, enc.encode(this.label || "device::\0"));
    } else if (hdr.command === OPEN) {
      this.pushAdb(OKAY, 10, hdr.arg0);
      this.pushAdb(CLSE, 10, hdr.arg0);
    }
  }
  async transferOut(endpoint: number, data: BufferSource) {
    assert.equal(endpoint, 2);
    const bytes = data as Uint8Array;
    if (this.proto === FB) {
      if (this.flavor === "fail") {
        throw new Error("Fastboot protocol error");
      }
      const cmd = dec.decode(bytes);
      if (this.flavor === "userspace" && cmd === "getvar:product") {
        this.rx.push(enc.encode("INFOboot-info"));
      }
      const reply = cmd === "getvar:product" && this.label
        ? `OKAY${this.label}`
        : cmd === "getvar:is-userspace" && this.flavor === "userspace" ? "OKAYyes" : "FAILnone";
      this.rx.push(enc.encode(reply));
    } else {
      this.handleAdb(bytes);
    }
    return { bytesWritten: bytes.byteLength, status: "ok" as const };
  }
  async transferIn() {
    if (this.flavor === "hang" && !this.paused) {
      this.paused = true;
      this.entered.resolve();
      await this.gate.promise;
    }
    const next = this.rx.shift();
    const data = next ? new DataView(next.buffer, next.byteOffset, next.byteLength) : null;
    return { data, status: "ok" as const };
  }
}

describe("webusbTransport", () => {
  it("checks WebUSB support and rejects unsupported contexts or picker errors", async () => {
    const bus = new MockUsbBus();
    const cases: readonly EnvCase[] = [
      [undefined, true, null, false, /browser environment/],
      [bus as unknown as USB, false, "Chrome/130", false, /HTTPS/],
      [undefined, true, "Firefox/130", false, /Firefox/],
      [null, true, "Chrome/130", true, /not supported/],
    ];
    for (const [usbVal, secure, ua, supported, pattern] of cases) {
      await withUsbEnv(usbVal, secure, ua, async () => {
        assert.equal(isWebUsbSupported(), supported);
        await assert.rejects(requestAndConnectUsbDevice(), pattern);
        assert.equal(await reconnectAuthorizedUsbDevice(["fastboot"]), null);
      });
    }
    await withBus(async (live) => {
      assert.equal(isWebUsbSupported(), true);
      assert.equal(getWebUsbUnsupportedReason(), null);
      await assert.rejects(requestAndConnectUsbDevice(), /No device selected/);
      assert.equal(await reconnectAuthorizedUsbDevice(["disconnected"]), null);
      assert.equal(live.getDevicesCalls, 0);
    });
  });
  it("connects Fastboot and ADB sessions, forwards logs and auth, and handles disconnect", () =>
    withBus(async (bus) => {
      const logs: string[] = [];
      const fb = new MockUsbDevice([FB], "lynx", "userspace");
      bus.pick(fb);
      const fbSession = await requestAndConnectUsbDevice((lvl, msg) => logs.push(`${lvl}:${msg}`));
      assert.deepEqual(bus.requestedFilters, [[FASTBOOT_USB_FILTER, ADB_USB_FILTER]]);
      assert.equal(fbSession.info.mode, "fastbootd");
      assert.equal(fbSession.info.codename, "lynx");
      assert.ok(logs.includes("info:(bootloader) boot-info"));
      await Promise.all([fbSession.close(), fbSession.close()]);
      const adb = new MockUsbDevice([ADB], "device::ro.product.device=husky\0", "auth");
      let authPrompts = 0;
      bus.pick(adb);
      const adbSession = await requestAndConnectUsbDevice(undefined, () => void (authPrompts += 1));
      assert.equal(adbSession.info.codename, "husky");
      assert.equal(authPrompts, 1);
      bus.emitDisconnect(new MockUsbDevice([ADB]));
      assert.equal(adb.opened, true);
      bus.emitDisconnect(adb);
      await adb.closed.promise;
      const expectedOps = ["open", "claim:0", "release:0", "close"];
      assert.equal(adb.opened, false);
      assert.deepEqual(fb.ops, expectedOps);
      assert.deepEqual(adb.ops, expectedOps);
    }));
  it("closes prior session on reconnect, falls back on composite devices, and throws errors", () =>
    withBus(async (bus) => {
      const dual = new MockUsbDevice([FB, ADB], "sideload::\0", "fail");
      bus.pick(dual);
      const first = await requestAndConnectUsbDevice();
      const second = await requestAndConnectUsbDevice();
      const closes = dual.ops.filter((op) => op === "close").length;
      assert.equal(first.info.mode, "adb-sideload");
      assert.equal(second.info.mode, "adb-sideload");
      assert.equal(bus.listeners.size, 1);
      assert.equal(closes, 3);
      await second.close();
      bus.pick(new MockUsbDevice([]));
      await assert.rejects(requestAndConnectUsbDevice(), /Phone is not in Fastboot or ADB mode\./);
      bus.pick(new MockUsbDevice([FB], "", "fail"));
      await assert.rejects(requestAndConnectUsbDevice(), /Fastboot protocol error/);
    }));
  it("rejects overlapping connects, skips busy devices, and filters authorized modes", () =>
    withBus(async (bus) => {
      const busy = new MockUsbDevice([FB], "shiba", "hang");
      bus.pick(busy);
      bus.setDevices(busy, new MockUsbDevice([FB], "akita"));
      const firstPromise = requestAndConnectUsbDevice();
      await busy.entered.promise;
      await assert.rejects(requestAndConnectUsbDevice(), /Already connecting to phone\./);
      const skipped = await reconnectAuthorizedUsbDevice(["fastboot"]);
      busy.gate.resolve();
      const first = await firstPromise;
      assert.equal(skipped?.info.codename, "akita");
      assert.equal(first.info.codename, "shiba");
      await Promise.all([first.close(), skipped?.close()]);
      const bootloader = new MockUsbDevice([FB], "felix");
      const userspace = new MockUsbDevice([FB], "felix", "userspace");
      bus.setDevices(new MockUsbDevice([]), bootloader, userspace);
      const matched = await reconnectAuthorizedUsbDevice(["fastbootd"]);
      assert.equal(matched?.info.mode, "fastbootd");
      assert.equal(bootloader.opened, false);
      await matched?.close();
      bus.setDevices(new MockUsbDevice([FB, ADB], "sideload::\0"));
      const preferred = await reconnectAuthorizedUsbDevice(["adb-sideload", "fastboot"]);
      assert.equal(preferred?.info.mode, "adb-sideload");
      await preferred?.close();
    }));
  it("handles pre-abort, mid-request abort, mid-connect abort, and disconnect", () =>
    withBus(async (bus) => {
      const aborted = AbortSignal.abort();
      await assertAbort(requestAndConnectUsbDevice(undefined, undefined, aborted));
      await assertAbort(reconnectAuthorizedUsbDevice([], undefined, undefined, aborted));
      const reqCtrl = new AbortController();
      bus.requestImpl = () => Promise.withResolvers<USBDevice>().promise;
      const reqPending = requestAndConnectUsbDevice(undefined, undefined, reqCtrl.signal);
      reqCtrl.abort();
      await assertAbort(reqPending);
      const startHanging = async (signal?: AbortSignal) => {
        const dev = new MockUsbDevice([FB], "", "hang");
        bus.pick(dev);
        const pending = requestAndConnectUsbDevice(undefined, undefined, signal);
        await dev.entered.promise;
        return [dev, pending] as const;
      };
      const midCtrl = new AbortController();
      const [slow, midPromise] = await startHanging(midCtrl.signal);
      midCtrl.abort();
      await assertAbort(midPromise);
      const [unplug, discPromise] = await startHanging();
      bus.emitDisconnect(unplug);
      await assert.rejects(discPromise, /Phone disconnected while connecting\./);
      assert.equal(slow.opened, false);
      assert.equal(unplug.opened, false);
    }));
  it("keeps aborted device busy until late-settling transfer cleanup finishes", () =>
    withBus(async (bus) => {
      const late = new MockUsbDevice([FB], "lynx", "hang");
      bus.pick(late);
      bus.setDevices(late);
      const ctrl = new AbortController();
      const firstConnect = requestAndConnectUsbDevice(undefined, undefined, ctrl.signal);
      await late.entered.promise;
      ctrl.abort();
      await assertAbort(firstConnect);
      await assert.rejects(requestAndConnectUsbDevice(), /Already connecting to phone\./);
      assert.equal(await reconnectAuthorizedUsbDevice(["fastboot"]), null);
      late.gate.resolve();
      for (let i = 0; i < 32; i += 1) {
        await Promise.resolve();
      }
      const nextSession = await requestAndConnectUsbDevice();
      assert.equal(nextSession.kind, "fastboot");
      assert.equal(nextSession.info.codename, "lynx");
      assert.equal(late.opened, true);
      await nextSession.close();
    }));
  it("falls through to matching interface on composite device after mode mismatch", () =>
    withBus(async (bus) => {
      const composite = new MockUsbDevice([FB, ADB]);
      bus.setDevices(composite);
      const session = await reconnectAuthorizedUsbDevice(["adb-sideload", "fastboot"]);
      assert.ok(session && session.fastboot);
      assert.equal(session.kind, "fastboot");
      assert.equal(session.info.mode, "fastboot");
      assert.equal(composite.opened, true);
      const ifaceOps = composite.ops.filter((op) => /^(claim|release):/.test(op));
      assert.deepEqual(ifaceOps, ["claim:1", "release:1", "claim:0"]);
      await session.close();
    }));
  it("releases and closes before forgetUsbDevice and tolerates missing or rejecting forget",
    async () => {
      const openDev = Object.assign(new MockUsbDevice([FB], "lynx"), { opened: true });
      openDev.markClaimed(0);
      await forgetUsbDevice(asUsb(openDev));
      assert.deepEqual([openDev.opened, openDev.forgetCalls], [false, 1]);
      assert.deepEqual(openDev.ops, ["release:0", "close", "forget"]);
      const noForget = Object.assign(new MockUsbDevice([FB]), { opened: true, forget: undefined });
      await assert.doesNotReject(forgetUsbDevice(asUsb(noForget)));
      assert.deepEqual(noForget.ops, ["close"]);
      const failForget = Object.assign(new MockUsbDevice([FB]), {
        opened: true, forgetError: new Error("Forget denied"),
      });
      await assert.doesNotReject(forgetUsbDevice(asUsb(failForget)));
      assert.deepEqual(failForget.ops, ["close", "forget"]);
    });
  it("keeps pairing intact on claim failure in request and warns without forget in reconnect",
    () => withImmediateTimers(() => withBus(async (bus) => {
      const requestDev = new MockUsbDevice([FB], "lynx", "claim-fail");
      bus.pick(requestDev);
      await assert.rejects(requestAndConnectUsbDevice(), UsbInterfaceClaimError);
      assert.deepEqual([requestDev.forgetCalls, requestDev.opened], [0, false]);
      const logs: string[] = [];
      const first = new MockUsbDevice([FB], "lynx", "claim-fail");
      const second = new MockUsbDevice([ADB], "husky", "claim-fail");
      bus.setDevices(first, second);
      const reconnected = await reconnectAuthorizedUsbDevice(
        ["fastboot", "adb-device"], (lvl, msg) => logs.push(`${lvl}:${msg}`)
      );
      assert.deepEqual([reconnected, first.forgetCalls, second.forgetCalls], [null, 0, 0]);
      assert.equal(logs.filter((entry) => entry.startsWith("warn:")).length, 1);
      assert.match(logs[0] ?? "", /adb kill-server/);
    })));
  it("connects matching authorized devices and skips non-matching or already-active devices", () =>
    withBus(async (bus) => {
      assert.equal(await connectAuthorizedUsbDevice(asUsb(new MockUsbDevice([]))), null);
      const stale = Object.assign(new MockUsbDevice([FB], "panther"), { opened: true });
      const fbSession = await connectAuthorizedUsbDevice(asUsb(stale));
      assert.deepEqual([fbSession?.kind, fbSession?.info.codename, stale.ops[0]],
        ["fastboot", "panther", "close"]);
      assert.equal(await connectAuthorizedUsbDevice(asUsb(stale)), null);
      await fbSession?.close();
      const adbDev = new MockUsbDevice([ADB], "device::ro.product.device=cheetah\0", "auth");
      let authPrompts = 0;
      const adbSession = await connectAuthorizedUsbDevice(
        asUsb(adbDev), undefined, () => void (authPrompts += 1)
      );
      assert.deepEqual([adbSession?.kind, adbSession?.info.codename, authPrompts],
        ["adb", "cheetah", 1]);
      await adbSession?.close();
      const busyDev = new MockUsbDevice([FB], "shiba", "hang");
      bus.pick(busyDev);
      const pending = requestAndConnectUsbDevice();
      await busyDev.entered.promise;
      assert.equal(await connectAuthorizedUsbDevice(asUsb(busyDev)), null);
      busyDev.gate.resolve();
      await (await pending).close();
    }));
  it("preserves composite UsbInterfaceClaimError and skips forget on non-contention errors", () =>
    withImmediateTimers(() => withBus(async (bus) => {
      const composite = new MockUsbDevice([FB, ADB], "lynx");
      composite.claimInterface = async (index: number) => {
        if (index === 0) throw new DOMException("Unable to claim interface.", "NetworkError");
        throw new DOMException("Secondary interface error.", "NotFoundError");
      };
      bus.pick(composite);
      await assert.rejects(requestAndConnectUsbDevice(), UsbInterfaceClaimError);
      assert.deepEqual([composite.forgetCalls, composite.opened], [0, false]);
      const notFoundDev = new MockUsbDevice([FB], "lynx");
      notFoundDev.claimInterface = async () => {
        throw new DOMException(
          "Failed to execute 'claimInterface' on 'USBDevice': missing.", "NotFoundError"
        );
      };
      bus.pick(notFoundDev);
      await assert.rejects(requestAndConnectUsbDevice(),
        (e: unknown) => e instanceof DOMException && e.name === "NotFoundError");
      assert.equal(notFoundDev.forgetCalls, 0);
    })));
  it("forwards abort signal into ADB probeDevice during connect", () =>
    withBus(async (bus) => {
      const probeHangAdb = new MockUsbDevice([ADB], "device::\0");
      const origTransferOut = probeHangAdb.transferOut.bind(probeHangAdb);
      let enteredProbe = false;
      probeHangAdb.transferOut = async (ep: number, data: BufferSource) => {
        const bytes = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        if (bytes.byteLength === 24 && decodeAdbHeader(bytes).command === OPEN) {
          enteredProbe = true;
          probeHangAdb.entered.resolve();
          await probeHangAdb.gate.promise;
        }
        return origTransferOut(ep, data);
      };
      bus.pick(probeHangAdb);
      const ctrl = new AbortController();
      const pendingAdb = requestAndConnectUsbDevice(undefined, undefined, ctrl.signal);
      await probeHangAdb.entered.promise;
      ctrl.abort();
      await assertAbort(pendingAdb);
      probeHangAdb.gate.resolve();
      assert.deepEqual([enteredProbe, probeHangAdb.opened], [true, false]);
    }));
  it("aborts Fastboot and ADB claim retries without reopening or forgetting", () =>
    withBus(async (bus) => {
      const origSet = globalThis.setTimeout;
      for (const proto of [FB, ADB]) {
        const ctrl = new AbortController(), dev = new MockUsbDevice([proto], "lynx", "claim-fail");
        globalThis.setTimeout = ((cb: () => void, ms?: number) => (
          queueMicrotask(() => ctrl.abort()), origSet(cb, ms)
        )) as typeof setTimeout;
        try {
          bus.pick(dev);
          await assertAbort(requestAndConnectUsbDevice(undefined, undefined, ctrl.signal));
        } finally {
          globalThis.setTimeout = origSet;
        }
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
        const opens = dev.ops.filter((op) => op === "open").length;
        assert.deepEqual([opens, dev.forgetCalls, dev.opened], [1, 0, false]);
      }
    }));
  it("normalizes raw Blink errors while preserving AbortError and NotFoundError", () =>
    withBus(async (bus) => {
      const cases: ReadonlyArray<readonly ["open" | "transferIn", DOMException, string]> = [
        [
          "transferIn",
          new DOMException(
            "Failed to execute 'transferIn' on 'USBDevice': A transfer error has occurred.",
            "NetworkError",
          ),
          "Phone disconnected while connecting. Check the cable and try again.",
        ],
        [
          "open",
          new DOMException("Access denied.", "SecurityError"),
          "USB access denied. Check permissions or drivers and try again.",
        ],
        [
          "open",
          new DOMException(
            "Failed to execute 'open' on 'USBDevice': Unable to open device.",
            "NetworkError",
          ),
          "Could not open USB connection. Replug the cable and try again.",
        ],
      ];
      for (const [hook, raw, expected] of cases) {
        const dev = new MockUsbDevice([FB], "lynx");
        dev[hook] = async () => {
          throw raw;
        };
        bus.pick(dev);
        await assert.rejects(requestAndConnectUsbDevice(), (err: unknown) =>
          err instanceof Error && !(err instanceof DOMException) && err.message === expected);
      }
      const kept = [
        new DOMException("Picker aborted.", "AbortError"),
        new DOMException("Device vanished.", "NotFoundError"),
        Object.assign(new Error("No device selected."), { name: "NotFoundError" }),
      ];
      for (const preserved of kept) {
        const dev = new MockUsbDevice([FB], "lynx");
        dev.open = async () => {
          throw preserved;
        };
        bus.pick(dev);
        await assert.rejects(requestAndConnectUsbDevice(), (err: unknown) =>
          err === preserved && (err instanceof DOMException || err instanceof Error) &&
          err.name === preserved.name);
      }
    }));
});
