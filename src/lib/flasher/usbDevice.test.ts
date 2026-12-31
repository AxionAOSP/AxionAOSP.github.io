// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLAIM_INTERFACE_RECOVERY_MESSAGE, EMPTY_BYTES, UsbInterfaceClaimError, assertNotAborted,
  createAbortError, findBulkInterface, formatUsbErrorMessage, getWebUsbUnsupportedReason,
  isClaimInterfaceError, isExpectedDisconnectError, isWebUsbSupported, openAndClaimInterface,
  releaseAndCloseDevice, toTransferBuffer, toUint8Array, type BulkInterfaceInfo,
} from "./usbDevice";

const ADB_CLASS = 0xff;
const ADB_SUBCLASS = 0x42;
const ADB_PROTOCOL = 0x01;
const ADB_MATCH: BulkInterfaceInfo = {
  configurationValue: 1, interfaceNumber: 3, alternateSetting: 1,
  inEndpoint: 1, outEndpoint: 2, inPacketSize: 1024, outPacketSize: 512,
};
const CLAIM_ERROR_MSG = "Unable to claim interface.";
const BLINK_CLAIM_PREFIX = "Failed to execute 'claimInterface' on 'USBDevice': ";
const rejectWith = (msg: string) => async (): Promise<never> => { throw new Error(msg); };
const makeClaimError = (msg = CLAIM_ERROR_MSG, name = "NetworkError") =>
  new DOMException(msg, name);
const isAbortError = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

interface MockConfigOptions {
  configurationValue?: number;
  interfaceNumber?: number;
  alternateSetting?: number;
  protocolCode?: number;
  alternateSettings?: readonly number[];
  claimed?: boolean;
}

function withGlobals(
  userAgent: string | undefined, isSecureContext: boolean, usb: USB | undefined, run: () => void
): void {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const savedSec = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  const set = (key: string, value: unknown) =>
    Object.defineProperty(globalThis, key, { value, configurable: true });
  const restore = (key: string, desc?: PropertyDescriptor) =>
    desc ? Object.defineProperty(globalThis, key, desc) : Reflect.deleteProperty(globalThis, key);
  set("navigator", userAgent === undefined ? undefined : { usb, userAgent });
  set("isSecureContext", isSecureContext);
  try {
    run();
  } finally {
    restore("navigator", savedNav);
    restore("isSecureContext", savedSec);
  }
}

function makeAlternate(alternateSetting: number, protocolCode: number): USBAlternateInterface {
  return {
    alternateSetting, interfaceClass: ADB_CLASS, interfaceSubclass: ADB_SUBCLASS,
    interfaceProtocol: protocolCode, interfaceName: "ADB",
    endpoints: [
      { endpointNumber: 1, direction: "in", type: "bulk", packetSize: 1024 },
      { endpointNumber: 2, direction: "out", type: "bulk", packetSize: 512 },
    ],
  };
}

function makeConfig(options: MockConfigOptions = {}): USBConfiguration {
  const alt = options.alternateSetting ?? 1;
  const proto = options.protocolCode ?? ADB_PROTOCOL;
  const alts = options.alternateSettings ?? [alt];
  return {
    configurationValue: options.configurationValue ?? 1, configurationName: null,
    interfaces: [{
      interfaceNumber: options.interfaceNumber ?? 3,
      alternate: makeAlternate(alt, proto),
      alternates: alts.map((setting) => makeAlternate(setting, proto)),
      claimed: options.claimed ?? false,
    }],
  };
}

const DEFAULT_CONFIG = makeConfig();
const BASE_DEVICE_PROPS = {
  vendorId: 0x18d1, productId: 0x4ee7, deviceClass: 0, deviceSubclass: 0, deviceProtocol: 0,
  manufacturerName: "Test", productName: "Device", serialNumber: "TEST1234",
  configuration: DEFAULT_CONFIG, configurations: [DEFAULT_CONFIG],
  reset: async (): Promise<void> => undefined,
  transferIn: rejectWith("Unexpected IN transfer"),
  transferOut: rejectWith("Unexpected OUT transfer"),
};

function makeDevice(overrides: Partial<USBDevice> = {}, calls?: string[],
  failOnOpen?: [call: number, error: Error]): USBDevice {
  let isOpened = overrides.opened ?? true;
  let openCalls = 0;
  const log = (name: string) => async (...args: ReadonlyArray<string | number>) => {
    calls?.push(args.length > 0 ? `${name}:${args.join(":")}` : name);
  };
  const open = async () => {
    if (failOnOpen && ++openCalls === failOnOpen[0]) {
      calls?.push("open-failed");
      throw failOnOpen[1];
    }
    isOpened = true;
    calls?.push("open");
  };
  const close = async () => {
    isOpened = false;
    calls?.push("close");
  };
  const device: USBDevice = {
    ...BASE_DEVICE_PROPS, opened: isOpened, open, close,
    selectConfiguration: log("selectConfiguration"), claimInterface: log("claimInterface"),
    releaseInterface: log("releaseInterface"), clearHalt: log("clearHalt"),
    selectAlternateInterface: log("selectAlternateInterface"), ...overrides,
  };
  if (calls) Object.defineProperty(device, "opened", { get: () => isOpened });
  return device;
}

function makeClaimHarness(opts: {
  opened: boolean;
  config?: USBConfiguration;
  failCount?: number;
  claimError?: Error;
  reset?: USBDevice["reset"];
  selectConfiguration?: USBDevice["selectConfiguration"];
  failOnOpen?: [call: number, error: Error];
}) {
  const [calls, delays]: [string[], number[]] = [[], []];
  let attempts = 0;
  const err = opts.claimError ?? makeClaimError();
  const device = makeDevice({
    opened: opts.opened,
    ...(opts.config ? { configuration: opts.config, configurations: [opts.config] } : {}),
    reset: opts.reset ?? (async () => { calls.push("reset"); }),
    ...(opts.selectConfiguration ? { selectConfiguration: opts.selectConfiguration } : {}),
    claimInterface: async (iface: number) => {
      attempts += 1;
      calls.push(`claimInterface:${iface}`);
      if (attempts <= (opts.failCount ?? Infinity)) throw err;
    },
  }, calls, opts.failOnOpen);
  return {
    device, calls, delays,
    delay: async (ms: number) => { delays.push(ms); },
    attempts: () => attempts,
  };
}

describe("WebUSB device helpers", () => {
  it("reports WebUSB support and browser-specific guidance", () => {
    const usb = {} as USB;
    withGlobals("Chrome/130.0", true, usb, () => {
      assert.equal(isWebUsbSupported(), true);
      assert.equal(getWebUsbUnsupportedReason(), null);
    });
    const cases = [
      [undefined, true, undefined, /browser environment/],
      ["Chrome/130", false, usb, /HTTPS/],
      ["iPhone OS 17_6", true, undefined, /desktop or Android/],
      ["Firefox/130", true, undefined, /Firefox/],
      ["Version/17 Safari/605", true, undefined, /Safari does/],
      ["Chrome/130 Safari/537", true, undefined, /^This browser/],
    ] as const;
    for (const [ua, secure, mockUsb, pattern] of cases) {
      withGlobals(ua, secure, mockUsb, () => {
        assert.equal(isWebUsbSupported(), false);
        assert.match(getWebUsbUnsupportedReason() ?? "", pattern);
      });
    }
  });

  it("converts Uint8Array and DataView views into ArrayBuffer-backed buffers", () => {
    const buf = new Uint8Array([10, 20, 30, 40, 50]).buffer;
    const whole = toTransferBuffer(new Uint8Array(buf));
    assert.equal(whole.buffer, buf);
    assert.deepEqual([...whole], [10, 20, 30, 40, 50]);
    const slice = toTransferBuffer(new Uint8Array(buf, 2, 2));
    assert.deepEqual([slice.buffer, slice.byteOffset, [...slice]], [buf, 2, [30, 40]]);
    const shared = new SharedArrayBuffer(5);
    new Uint8Array(shared).set([1, 2, 3, 4, 5]);
    const sharedOut = toTransferBuffer(new Uint8Array(shared, 1, 3));
    assert.deepEqual([sharedOut.buffer instanceof ArrayBuffer, [...sharedOut]], [true, [2, 3, 4]]);
    const viewOut = toUint8Array(new DataView(buf, 1, 3));
    assert.deepEqual([viewOut.buffer, [...viewOut]], [buf, [20, 30, 40]]);
    const sharedView = toUint8Array(new DataView(shared, 2, 2));
    assert.deepEqual([sharedView.buffer instanceof ArrayBuffer, [...sharedView]], [true, [3, 4]]);
    assert.equal(toUint8Array(null), EMPTY_BYTES);
    assert.equal(toUint8Array(undefined), EMPTY_BYTES);
    assert.equal(toUint8Array(new DataView(buf, 1, 0)), EMPTY_BYTES);
  });

  it("creates AbortError and classifies expected disconnect errors", () => {
    const abortErr = createAbortError();
    assert.deepEqual([abortErr instanceof DOMException, abortErr.name], [true, "AbortError"]);
    const ctrl = new AbortController();
    assert.doesNotThrow(() => assertNotAborted(ctrl.signal));
    assert.doesNotThrow(() => assertNotAborted(undefined));
    ctrl.abort();
    assert.throws(() => assertNotAborted(ctrl.signal), isAbortError);
    for (const name of ["NetworkError", "NotFoundError", "InvalidStateError"]) {
      assert.equal(isExpectedDisconnectError(new DOMException("lost", name)), true);
    }
    const messages = [
      "Device disconnected", "USB transfer error", "No device selected",
      "Interface not found", "Device is closing", "Unable to claim interface",
    ];
    for (const message of messages) {
      assert.equal(isExpectedDisconnectError(new Error(message)), true);
    }
    assert.equal(isExpectedDisconnectError(new DOMException("disconnect", "AbortError")), false);
    assert.equal(isExpectedDisconnectError(new Error("Unexpected protocol error")), false);
    assert.equal(isExpectedDisconnectError("disconnect"), false);
  });

  it("finds a matching bulk interface with IN and OUT endpoints", () => {
    const device = makeDevice();
    const filter = { classCode: ADB_CLASS, subclassCode: ADB_SUBCLASS, protocolCode: ADB_PROTOCOL };
    assert.deepEqual(findBulkInterface(device, filter), ADB_MATCH);
    assert.equal(findBulkInterface(device, { ...filter, protocolCode: 0x03 }), null);
  });

  it("enforces device filters and skips rescanning the active configuration", () => {
    const device = makeDevice();
    assert.equal(findBulkInterface(device, { vendorId: 0x9999 }), null);
    assert.equal(findBulkInterface(device, { productId: 0x9999 }), null);
    assert.equal(findBulkInterface(device, { serialNumber: "OTHER" }), null);
    let activeReads = 0;
    const activeConfig: USBConfiguration = {
      configurationValue: 1, configurationName: null,
      get interfaces() {
        activeReads += 1;
        return [];
      },
    };
    const fallbackConfig = makeConfig({ configurationValue: 2, protocolCode: 0x03 });
    const multi = makeDevice({
      configuration: activeConfig, configurations: [activeConfig, fallbackConfig],
    });
    assert.equal(findBulkInterface(multi, { protocolCode: 0x03 })?.configurationValue, 2);
    assert.equal(activeReads, 1);
  });

  it("opens, selects configuration, and claims interface without open-time clearHalt", async () => {
    const calls: string[] = [];
    const cold = makeDevice({ opened: false, configuration: null }, calls);
    await openAndClaimInterface(cold, ADB_MATCH);
    assert.deepEqual(calls, [
      "open", "selectConfiguration:1", "claimInterface:3", "selectAlternateInterface:3:1",
    ]);
    assert.equal(calls.some((call) => call.startsWith("clearHalt")), false);
  });

  it("converts null-config selectConfiguration EBUSY into UsbInterfaceClaimError", async () => {
    const busyErrors = [makeClaimError("Unable to set device configuration."), new Error("EBUSY")];
    for (const busyError of busyErrors) {
      const calls: string[] = [];
      const dev = makeDevice({
        opened: false, configuration: null, selectConfiguration: async () => { throw busyError; },
      }, calls);
      await assert.rejects(
        openAndClaimInterface(dev, ADB_MATCH, { retryDelayMs: 0 }), UsbInterfaceClaimError
      );
      assert.deepEqual([calls, dev.opened], [["open", "close"], false]);
    }
    const disconnectError = makeClaimError("The device was disconnected.");
    const unplugged = makeDevice({
      opened: false, configuration: null,
      selectConfiguration: async () => { throw disconnectError; },
    });
    await assert.rejects(
      openAndClaimInterface(unplugged, ADB_MATCH, { retryDelayMs: 0 }),
      (caught: unknown) => caught === disconnectError
    );
    const activeCalls: string[] = [];
    await openAndClaimInterface(makeDevice({ opened: false }, activeCalls), ADB_MATCH);
    assert.equal(activeCalls.some((call) => call.startsWith("selectConfiguration")), false);
  });

  it("re-selects alternate setting 0 on an already-claimed interface", async () => {
    const calls: string[] = [];
    const claimed = makeConfig({ alternateSettings: [0, 1], claimed: true });
    const device = makeDevice({ configuration: claimed, configurations: [claimed] }, calls);
    await openAndClaimInterface(device, { ...ADB_MATCH, alternateSetting: 0 });
    await openAndClaimInterface(device, ADB_MATCH);
    const altCalls = calls.filter((call) => call.startsWith("selectAlternateInterface"));
    assert.deepEqual(altCalls, ["selectAlternateInterface:3:0"]);
  });

  it("rolls back non-claim failures and cleans stale pre-opened handles", async () => {
    const failCalls: string[] = [];
    const failDev = makeDevice(
      { opened: false, claimInterface: rejectWith("Interface busy") }, failCalls
    );
    await assert.rejects(
      openAndClaimInterface(failDev, ADB_MATCH, { retryDelayMs: 0 }), /Interface busy/
    );
    assert.deepEqual(failCalls, ["open", "close"]);
    const staleCalls: string[] = [];
    const staleDev = makeDevice({
      opened: true, configuration: null, selectAlternateInterface: rejectWith("Alternate rejected"),
    }, staleCalls);
    await assert.rejects(
      openAndClaimInterface(staleDev, ADB_MATCH, { retryDelayMs: 0 }), /Alternate rejected/
    );
    assert.deepEqual(staleCalls, [
      "close", "open", "selectConfiguration:1", "claimInterface:3", "releaseInterface:3", "close",
    ]);
  });

  it("recovers on the second claim retry with reset, selectConfiguration, and backoff",
    async () => {
      const h = makeClaimHarness({
        opened: true, config: makeConfig({ claimed: true }), failCount: 2,
      });
      await openAndClaimInterface(h.device, ADB_MATCH, { delay: h.delay });
      assert.deepEqual([h.attempts(), h.delays, h.device.opened], [3, [150, 350], true]);
      assert.deepEqual(h.calls, [
        "releaseInterface:3", "close", "open", "claimInterface:3",
        "releaseInterface:3", "close", "open", "reset", "selectConfiguration:1", "claimInterface:3",
        "releaseInterface:3", "close", "open", "reset", "selectConfiguration:1", "claimInterface:3",
      ]);
    });

  it("handles non-finite retryDelayMs, non-disconnect reset failure, and reset unplug",
    async () => {
      for (const retryDelayMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
        const h = makeClaimHarness({ opened: false, failCount: 1 });
        await openAndClaimInterface(h.device, ADB_MATCH, { retryDelayMs });
        assert.equal(h.attempts(), 2);
      }
      const fb = makeClaimHarness({
        opened: true, failCount: 1,
        reset: async () => {
          fb.calls.push("reset-failed");
          throw makeClaimError("Unable to reset.");
        },
      });
      await openAndClaimInterface(fb.device, ADB_MATCH, { delay: async () => undefined });
      assert.deepEqual(fb.calls, [
        "close", "open", "claimInterface:3", "close", "open", "reset-failed", "claimInterface:3",
      ]);
      const unplugErr = makeClaimError("Device disconnected.", "NotFoundError");
      const unplugged = makeClaimHarness({ opened: true, reset: async () => { throw unplugErr; } });
      await assert.rejects(
        openAndClaimInterface(unplugged.device, ADB_MATCH, { delay: async () => undefined }),
        (err: unknown) => err === unplugErr
      );
      assert.equal(unplugged.device.opened, false);
      assert.deepEqual(unplugged.calls,
        ["close", "open", "claimInterface:3", "close", "open", "close"]);
      const openErr = makeClaimError("Gone.", "NotFoundError");
      const openFail = makeClaimHarness({ opened: false, failOnOpen: [2, openErr] });
      await assert.rejects(
        openAndClaimInterface(openFail.device, ADB_MATCH, { delay: async () => undefined }),
        (err: unknown) => err === openErr
      );
      assert.deepEqual(openFail.calls, ["open", "claimInterface:3", "close", "open-failed"]);
    });

  it("retries fresh closed devices without reset and throws recovery error", async () => {
    const expected =
      "ADB server may be holding this phone. Run 'adb kill-server' to detect your phone.";
    assert.equal(CLAIM_INTERFACE_RECOVERY_MESSAGE, expected);
    const h = makeClaimHarness({
      opened: false, claimError: makeClaimError(`${BLINK_CLAIM_PREFIX}${CLAIM_ERROR_MSG}`),
    });
    await assert.rejects(
      openAndClaimInterface(h.device, ADB_MATCH, { delay: h.delay }),
      (err: unknown) => err instanceof UsbInterfaceClaimError && err.message === expected
    );
    assert.deepEqual([h.attempts(), h.delays, h.device.opened], [3, [150, 350], false]);
    assert.deepEqual(h.calls, [
      "open", "claimInterface:3", "close",
      "open", "claimInterface:3", "close",
      "open", "claimInterface:3", "close",
    ]);
    assert.equal(isClaimInterfaceError(new UsbInterfaceClaimError()), true);
    assert.equal(isClaimInterfaceError(new Error(CLAIM_ERROR_MSG)), true);
    assert.equal(isClaimInterfaceError(new Error("Interface busy")), false);
  });

  it("resets already-opened devices on claim retries until exhausting", async () => {
    const h = makeClaimHarness({ opened: true });
    await assert.rejects(
      openAndClaimInterface(h.device, ADB_MATCH, { delay: h.delay }),
      (err: unknown) =>
        err instanceof UsbInterfaceClaimError && err.message === CLAIM_INTERFACE_RECOVERY_MESSAGE
    );
    assert.deepEqual([h.delays, h.device.opened], [[150, 350], false]);
    assert.deepEqual(h.calls, [
      "close", "open", "claimInterface:3", "close",
      "open", "reset", "selectConfiguration:1", "claimInterface:3", "close",
      "open", "reset", "selectConfiguration:1", "claimInterface:3", "close",
    ]);
  });

  it("formats WebUSB errors into brief plain recovery messages", () => {
    const denied = "USB access denied. Check permissions or drivers and try again.";
    const disc = "Phone disconnected while connecting. Check the cable and try again.";
    const openErr = "Could not open USB connection. Replug the cable and try again.";
    const fallback = "Could not connect to phone. Try again.";
    const customClaim = formatUsbErrorMessage(new UsbInterfaceClaimError("  Custom claim.  "));
    assert.equal(customClaim, "Custom claim.");
    const blankClaim = formatUsbErrorMessage(new UsbInterfaceClaimError("   "));
    assert.equal(blankClaim, CLAIM_INTERFACE_RECOVERY_MESSAGE);
    assert.equal(formatUsbErrorMessage(makeClaimError()), CLAIM_INTERFACE_RECOVERY_MESSAGE);
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [new Error("Access denied."), denied], [new Error("Not allowed"), denied],
      [new Error("SecurityError"), denied], [new Error("transferIn failed"), disc],
      [new Error("transferOut failed"), disc], [new Error("USB transfer error"), disc],
      [new Error("Device was disconnected"), disc], [new Error("No device selected"), disc],
      [new Error("Failed to execute 'open'"), openErr],
      [new Error("Unable to open device"), openErr],
      [new DOMException("claimInterface failed", "NotFoundError"), "claimInterface failed"],
      [new Error("  Custom failure  "), "Custom failure"],
      [new Error("   "), fallback], [null, fallback],
    ];
    for (const [err, expected] of cases) assert.equal(formatUsbErrorMessage(err), expected);
    assert.equal(formatUsbErrorMessage(undefined, "Fallback copy."), "Fallback copy.");
  });

  it("retries when selectConfiguration is busy after reset and aborts during second backoff",
    async () => {
      let selectCalls = 0;
      const busy = makeClaimHarness({
        opened: true, failCount: 1,
        selectConfiguration: async () => {
          if (++selectCalls === 1) throw makeClaimError("Busy.");
        },
      });
      await openAndClaimInterface(busy.device, ADB_MATCH, { delay: busy.delay });
      assert.deepEqual([selectCalls, busy.delays, busy.device.opened], [2, [150, 350], true]);
      const ctrl = new AbortController();
      const abort = makeClaimHarness({ opened: true });
      await assert.rejects(openAndClaimInterface(abort.device, ADB_MATCH, {
        signal: ctrl.signal,
        delay: async (ms) => {
          abort.delays.push(ms);
          if (abort.delays.length === 2) ctrl.abort();
        },
      }), isAbortError);
      assert.deepEqual([abort.delays, abort.device.opened], [[150, 350], false]);
      assert.deepEqual(abort.calls, [
        "close", "open", "claimInterface:3", "close",
        "open", "reset", "selectConfiguration:1", "claimInterface:3", "close",
      ]);
    });

  it("excludes Blink-prefixed non-contention errors from claim classification and retry",
    async () => {
      const disconnectErr = new Error(`${BLINK_CLAIM_PREFIX}device disconnected.`);
      const blinkErrors = [
        makeClaimError(`${BLINK_CLAIM_PREFIX}The requested interface could not be found.`,
          "NotFoundError"),
        makeClaimError(`${BLINK_CLAIM_PREFIX}The requested interface implements a protected class.`,
          "SecurityError"),
        makeClaimError(`${BLINK_CLAIM_PREFIX}The device must be opened first.`,
          "InvalidStateError"),
      ];
      for (const err of [
        ...blinkErrors, makeClaimError(CLAIM_ERROR_MSG, "AbortError"),
        makeClaimError(CLAIM_ERROR_MSG, "NotFoundError"), disconnectErr,
      ]) assert.equal(isClaimInterfaceError(err), false);
      assert.equal(formatUsbErrorMessage(blinkErrors[1]),
        "USB access denied. Check permissions or drivers and try again.");
      assert.equal(formatUsbErrorMessage(blinkErrors[2]), blinkErrors[2].message);
      assert.equal(formatUsbErrorMessage(disconnectErr),
        "Phone disconnected while connecting. Check the cable and try again.");
      for (const err of blinkErrors) {
        const h = makeClaimHarness({ opened: false, claimError: err });
        await assert.rejects(openAndClaimInterface(h.device, ADB_MATCH, { retryDelayMs: 60_000 }),
          (caught: unknown) => caught === err);
        assert.deepEqual([h.attempts(), h.calls], [1, ["open", "claimInterface:3", "close"]]);
      }
    });

  it("aborts claim retry delay directly and guards pre-aborted signals", async () => {
    const preCalls: string[] = [];
    await assert.rejects(openAndClaimInterface(makeDevice({ opened: false }, preCalls), ADB_MATCH,
      { signal: AbortSignal.abort() }), isAbortError);
    assert.deepEqual(preCalls, []);
    const ctrl = new AbortController();
    let [scheduledMs, cleared] = [0, 0];
    const [origSet, origClear] = [globalThis.setTimeout, globalThis.clearTimeout];
    globalThis.setTimeout = ((cb: () => void, ms?: number) => (
      scheduledMs = ms ?? 0, queueMicrotask(() => ctrl.abort()), origSet(cb, ms)
    )) as typeof setTimeout;
    globalThis.clearTimeout = ((id: Parameters<typeof clearTimeout>[0]) => (
      cleared += 1, origClear(id)
    )) as typeof clearTimeout;
    try {
      const h = makeClaimHarness({ opened: false });
      await assert.rejects(openAndClaimInterface(h.device, ADB_MATCH,
        { retryDelayMs: 60_000, signal: ctrl.signal }), isAbortError);
      assert.deepEqual(
        [scheduledMs, cleared, h.attempts(), h.device.opened], [60_000, 1, 1, false]
      );
      assert.deepEqual(h.calls, ["open", "claimInterface:3", "close"]);
    } finally {
      [globalThis.setTimeout, globalThis.clearTimeout] = [origSet, origClear];
    }
  });

  it("throws AbortError when aborted during selectAlternateInterface rejection", async () => {
    const [ctrl, calls] = [new AbortController(), [] as string[]];
    const altConfig = makeConfig({ alternateSetting: 0, alternateSettings: [0, 1] });
    const device = makeDevice({
      opened: false, configuration: altConfig, configurations: [altConfig],
      selectAlternateInterface: async (iface, setting) => {
        calls.push(`selectAlternateInterface:${iface}:${setting}`);
        ctrl.abort();
        throw new DOMException("Transfer failed.", "NetworkError");
      },
    }, calls);
    await assert.rejects(
      openAndClaimInterface(device, ADB_MATCH, { signal: ctrl.signal }), isAbortError
    );
    assert.equal(device.opened, false);
    assert.deepEqual(calls, [
      "open", "claimInterface:3", "selectAlternateInterface:3:1", "releaseInterface:3", "close",
    ]);
  });

  it("preserves the original setup error when rollback releaseInterface throws", async () => {
    const calls: string[] = [];
    const device = makeDevice({
      opened: false, configuration: null,
      selectAlternateInterface: rejectWith("Unsupported alternate"),
      releaseInterface: async () => {
        calls.push("release-threw");
        throw new Error("Ignored release failure");
      },
    }, calls);
    await assert.rejects(openAndClaimInterface(device, ADB_MATCH), /Unsupported alternate/);
    assert.deepEqual(calls, [
      "open", "selectConfiguration:1", "claimInterface:3", "release-threw", "close",
    ]);
  });

  it("releases claimed interfaces deduplicated before closing and ignores errors", async () => {
    const calls: string[] = [];
    await releaseAndCloseDevice(makeDevice({ opened: true }, calls), 3);
    assert.deepEqual(calls, ["releaseInterface:3", "close"]);
    const multiConfig: USBConfiguration = {
      configurationValue: 1, configurationName: null,
      interfaces: [
        { ...DEFAULT_CONFIG.interfaces[0], interfaceNumber: 1, claimed: true },
        { ...DEFAULT_CONFIG.interfaces[0], interfaceNumber: 2, claimed: false },
        { ...DEFAULT_CONFIG.interfaces[0], interfaceNumber: 3, claimed: true },
      ],
    };
    const [claimedCalls, dedupCalls]: [string[], string[]] = [[], []];
    await releaseAndCloseDevice(
      makeDevice({ opened: true, configuration: multiConfig }, claimedCalls), null);
    await releaseAndCloseDevice(
      makeDevice({ opened: true, configuration: multiConfig }, dedupCalls), 3);
    assert.deepEqual(claimedCalls, ["releaseInterface:1", "releaseInterface:3", "close"]);
    assert.deepEqual(dedupCalls, ["releaseInterface:3", "releaseInterface:1", "close"]);
    const failing = makeDevice({
      opened: true, releaseInterface: rejectWith("Release error"), close: rejectWith("Close error"),
    });
    await assert.doesNotReject(releaseAndCloseDevice(failing, 3));
    const closedCalls: string[] = [];
    await releaseAndCloseDevice(makeDevice({ opened: false }, closedCalls), 3);
    assert.deepEqual(closedCalls, []);
  });
});
