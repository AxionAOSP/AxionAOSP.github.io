// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { FastbootWebUsbClient } from "@/lib/flasher/fastbootTransport";
import type { LiveDeviceInfo, UsbConnectionMode } from "@/lib/flasher/types";
import { UsbInterfaceClaimError, type ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import {
  connectAuthorizedSession, type FlasherExecutionCatalog, type FlasherExecutionDeps,
} from "./flasherExecutionActions";
import {
  MAX_AUTO_CONNECT_ATTEMPTS, attachUsbConnectionListeners, cleanupExecutionContext,
  probeAuthorizedDevices, reprobeAuthorizedAfterError, resetAutoConnectAttempts,
  shouldSuppressConnectErrorLog, stopExecutionAndDropSession,
  type ExecutionRunnerContext, type ExecutionViewState,
} from "./flasherUsbListeners";

const TEST_VENDOR_ID = 0x18d1;
const TEST_PRODUCT_ID = 0x4ee0;
const ALT_PRODUCT_ID = 0x4ee1;
const CLAIM_ERROR = new UsbInterfaceClaimError("Unable to claim USB interface.");
const TEST_PROPS = { "ro.product.device": "cheetah" };
const BASE_VIEW: ExecutionViewState = {
  liveDevice: null, isConnecting: false, awaitingAdbAuth: false, connectError: null,
  isRunning: false, stepStatuses: {}, stepErrors: {}, waitingPrompt: null,
  progress: null, deltaFallbackOffer: null, confirmOpen: false,
};
const noop = () => undefined;
const noopAsync = async () => undefined;
const BASE_CATALOG: FlasherExecutionCatalog = {
  autoSelectUsbDevice: noop, mode: "ota-update", flavor: "GMS", activeBundle: null,
  activeCdnFile: null, effectiveRelease: null, isBundleBlocked: false, setFlavor: noop,
  setFailedDeltaIds: noop, setPreferDelta: noop, setSelectedCdnFile: noop, setMode: noop,
  setLocalPackages: noop,
};

type UsbConnHandler = (this: USB, ev: USBConnectionEvent) => void;
type UsbListener = UsbConnHandler | EventListenerOrEventListenerObject | null;
interface FakeUsbApi extends USB {
  devices: USBDevice[];
  disconnectListeners: Set<UsbConnHandler>;
  connectListeners: Set<UsbConnHandler>;
  emit: (type: "connect" | "disconnect", device: USBDevice) => void;
}
interface SessionOptions {
  mode?: UsbConnectionMode;
  usbDevice?: USBDevice;
  detectDevice?: () => Promise<LiveDeviceInfo>;
  closeImpl?: () => Promise<void>;
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function createFakeDevice(productId = TEST_PRODUCT_ID, serialNumber = "SER1"): USBDevice {
  return {
    vendorId: TEST_VENDOR_ID, productId, deviceClass: 0, deviceSubclass: 0, deviceProtocol: 0,
    manufacturerName: "Test", productName: "Device", serialNumber, configuration: null,
    configurations: [], opened: true, open: noopAsync, close: noopAsync, reset: noopAsync,
    selectConfiguration: noopAsync, claimInterface: noopAsync, releaseInterface: noopAsync,
    selectAlternateInterface: noopAsync, clearHalt: noopAsync,
    transferIn: async () => ({ status: "ok" as const, data: new DataView(new ArrayBuffer(0)) }),
    transferOut: async () => ({ status: "ok" as const, bytesWritten: 0 }),
    forget: noopAsync,
  };
}

function createFakeUsb(devices: USBDevice[] = []): FakeUsbApi {
  const disconnectListeners = new Set<UsbConnHandler>();
  const connectListeners = new Set<UsbConnHandler>();
  const setFor = (type: string) => (type === "disconnect" ? disconnectListeners : connectListeners);
  const usb = Object.assign(new EventTarget(), {
    devices, disconnectListeners, connectListeners,
    getDevices: async () => [...usb.devices],
    requestDevice: async () => createFakeDevice(),
    addEventListener: (type: string, handler: UsbListener) => {
      if (typeof handler === "function") setFor(type).add(handler);
    },
    removeEventListener: (type: string, handler: UsbListener) => {
      if (typeof handler === "function") setFor(type).delete(handler);
    },
    emit(type: "connect" | "disconnect", device: USBDevice) {
      const event = Object.assign(new Event(type), { device }) as USBConnectionEvent;
      for (const handler of [...setFor(type)]) handler.call(usb, event);
    },
  });
  return usb as unknown as FakeUsbApi;
}

function createFakeSession(options?: SessionOptions) {
  const usbDevice = options?.usbDevice ?? createFakeDevice();
  const info = buildLiveDeviceInfoFromProps(options?.mode ?? "fastboot", "SER1", TEST_PROPS);
  const fastboot = new FastbootWebUsbClient(usbDevice);
  fastboot.probeDevice = options?.detectDevice ?? (async () => info);
  let closed = 0;
  const session: ConnectedUsbSession = {
    kind: "fastboot", usbDevice, info, fastboot,
    get isClosed() {
      return closed > 0;
    },
    async close() {
      closed += 1;
      await options?.closeImpl?.();
    },
  };
  return { session, closedCount: () => closed };
}

function createHarness(depOverrides?: Partial<FlasherExecutionDeps>) {
  let view = BASE_VIEW;
  let running = false;
  const logs: string[] = [];
  const forgotten: USBDevice[] = [];
  const authorizedCalls: USBDevice[] = [];
  const selectedUsb: string[] = [];
  const unmountAbort = new AbortController();
  const origAuth = depOverrides?.connectAuthorizedUsbSession ?? (async () => null);
  const origForget = depOverrides?.forgetUsbDevice ?? noopAsync;
  const deps: FlasherExecutionDeps = {
    executePlan: async () => ({ succeeded: true }), isWebUsbSupported: () => true,
    getWebUsbUnsupportedReason: () => null, rebootReconnectDelayMs: 0,
    requestUsbSession: async () => createFakeSession().session,
    reconnectUsbSession: async () => null, ...depOverrides,
    connectAuthorizedUsbSession: (d, s) => (authorizedCalls.push(d), origAuth(d, s)),
    forgetUsbDevice: (d) => (forgotten.push(d), origForget(d)),
  };
  const catalog: FlasherExecutionCatalog = {
    ...BASE_CATALOG, autoSelectUsbDevice: (c) => { selectedUsb.push(c); },
  };
  const ctx: ExecutionRunnerContext = {
    deps, catalog, unmountAbort, unmountSignal: unmountAbort.signal,
    connecting: false, session: null, connectAbort: null, activeCommandAbort: null,
    rebootAbort: null, confirmPlanKey: null, abort: null, deltaOffer: null,
    checkpoint: null, lastConnectError: null,
    isRunning: () => running, isWaitingCheckpoint: () => ctx.checkpoint !== null,
    alive: () => !unmountAbort.signal.aborted,
    patchView: (next) => {
      if (ctx.alive()) view = typeof next === "function" ? next(view) : { ...view, ...next };
    },
    patch: (next) => ctx.patchView(next),
    setRunning: (next) => { running = next; },
    log: (level, message) => { if (ctx.alive()) logs.push(`${level}:${message}`); },
  };
  return { ctx, logs, forgotten, authorizedCalls, selectedUsb, getView: () => view };
}

const restoreDescriptor = (target: object, key: string, desc?: PropertyDescriptor) =>
  (desc ? Object.defineProperty(target, key, desc) : Reflect.deleteProperty(target, key));

async function withUsb(
  usb: FakeUsbApi | undefined,
  run: (pagehide: Set<EventListener>, emitHide: () => void) => Promise<void>
): Promise<Set<EventListener>> {
  const pagehide = new Set<EventListener>();
  const fakeWindow = {
    addEventListener: (t: string, h: EventListener) => { if (t === "pagehide") pagehide.add(h); },
    removeEventListener: (_t: string, h: EventListener) => { pagehide.delete(h); },
  };
  const prevUsb = Object.getOwnPropertyDescriptor(navigator, "usb");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(navigator, "usb", { value: usb, configurable: true });
  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
  try {
    await run(pagehide, () => [...pagehide].forEach((handler) => handler(new Event("pagehide"))));
  } finally {
    restoreDescriptor(navigator, "usb", prevUsb);
    restoreDescriptor(globalThis, "window", prevWindow);
  }
  return pagehide;
}

async function withListeners(
  harness: { ctx: ExecutionRunnerContext },
  run: (usb: FakeUsbApi, emitHide: () => void) => Promise<void>,
  setup?: (usb: FakeUsbApi) => void
) {
  const usb = createFakeUsb();
  setup?.(usb);
  const pagehide = await withUsb(usb, async (_ph, emitHide) => {
    const detach = attachUsbConnectionListeners(harness.ctx);
    try {
      await run(usb, emitHide);
    } finally {
      detach();
    }
  });
  return { usb, pagehide };
}

async function emitAndFlush(
  usb: FakeUsbApi, type: "connect" | "disconnect", device: USBDevice, turns = 6
): Promise<void> {
  usb.emit(type, device);
  await flushMicrotasks(turns);
}

const countDeviceCalls = (calls: USBDevice[], device: USBDevice): number =>
  calls.filter((candidate) => candidate === device).length;
const failOnDevice = (badDevice: USBDevice) =>
  async (device: USBDevice): Promise<ConnectedUsbSession | null> => {
    if (device === badDevice) throw CLAIM_ERROR;
    return null;
  };
async function probeTimes(ctx: ExecutionRunnerContext, count: number) {
  for (let i = 0; i < count; i += 1) await probeAuthorizedDevices(ctx);
}
function startReprobe(ctx: ExecutionRunnerContext, usb: FakeUsbApi, devices: USBDevice[]) {
  usb.devices = devices;
  ctx.lastConnectError = CLAIM_ERROR.message;
  return reprobeAuthorizedAfterError(ctx);
}

async function runDisconnectRace(
  ctx: ExecutionRunnerContext, usb: FakeUsbApi, device: USBDevice,
  enter: () => void, leave: () => void
): Promise<number> {
  const blocker = Promise.withResolvers<void>();
  const fake = createFakeSession({ usbDevice: device, closeImpl: () => blocker.promise });
  ctx.session = fake.session;
  usb.emit("disconnect", device);
  enter();
  blocker.resolve();
  await flushMicrotasks();
  leave();
  return fake.closedCount();
}

describe("flasherUsbListeners", () => {
  it("forgets unplugged devices only when idle, guards races, and cleans up", async () => {
    const order: string[] = [];
    const devA = createFakeDevice(TEST_PRODUCT_ID);
    const devB = createFakeDevice(ALT_PRODUCT_ID);
    const active = createFakeSession({
      usbDevice: devA,
      closeImpl: async () => {
        await Promise.resolve();
        order.push("close");
      },
    });
    const harness = createHarness({
      forgetUsbDevice: async (device) => { if (device === devA) order.push("forget"); },
    });
    harness.ctx.session = active.session;
    harness.ctx.patchView({ liveDevice: active.session.info, awaitingAdbAuth: true });
    const { usb, pagehide } = await withListeners(harness, async (fakeUsb) => {
      fakeUsb.emit("disconnect", devB);
      await emitAndFlush(fakeUsb, "disconnect", devA);
      assert.deepEqual([harness.ctx.session, harness.getView().liveDevice, order, harness.forgotten,
        harness.logs.includes("warn:Phone disconnected.")],
      [null, null, ["close", "forget"], [devB, devA], true]);
      harness.ctx.connecting = true;
      fakeUsb.emit("disconnect", devB);
      harness.ctx.connecting = false;
      const c1 = await runDisconnectRace(harness.ctx, fakeUsb, devA,
        () => harness.ctx.setRunning(true), () => harness.ctx.setRunning(false));
      const c2 = await runDisconnectRace(harness.ctx, fakeUsb, devA,
        () => { harness.ctx.connecting = true; }, () => { harness.ctx.connecting = false; });
      const c3 = await runDisconnectRace(harness.ctx, fakeUsb, devA,
        () => { harness.ctx.rebootAbort = new AbortController(); },
        () => { harness.ctx.rebootAbort = null; });
      assert.deepEqual([c1, c2, c3, harness.forgotten.length], [1, 1, 1, 2]);
    });
    assert.deepEqual([usb.connectListeners.size, usb.disconnectListeners.size, pagehide.size],
      [0, 0, 0]);
  });

  it("aborts active run state and clears view on pagehide", async () => {
    const active = createFakeSession();
    const harness = createHarness();
    const abortCtrl = new AbortController();
    const checkpointArgs: Array<boolean | undefined> = [];
    harness.ctx.session = active.session;
    harness.ctx.abort = abortCtrl;
    harness.ctx.confirmPlanKey = "stale";
    harness.ctx.checkpoint = (aborted) => checkpointArgs.push(aborted);
    harness.ctx.setRunning(true);
    const progress = {
      phase: "Flash", transferredBytes: 1, totalBytes: 2, percent: 50, bytesPerSecond: 1,
    };
    const step = { id: "step-1", type: "adb-sideload" as const, title: "OTA", detail: "Run" };
    harness.ctx.patchView({
      liveDevice: active.session.info, awaitingAdbAuth: true, confirmOpen: true, isRunning: true,
      connectError: "stale-error", progress, waitingPrompt: { step, prompt: "Confirm" },
    });
    await withListeners(harness, async (_usb, emitHide) => {
      emitHide();
      await flushMicrotasks();
      assert.deepEqual([abortCtrl.signal.aborted, checkpointArgs, harness.ctx.abort,
        harness.ctx.checkpoint, harness.ctx.confirmPlanKey, harness.ctx.isRunning(),
        active.closedCount(), harness.forgotten.length],
      [true, [true], null, null, null, false, 1, 0]);
      const v = harness.getView();
      assert.deepEqual([v.waitingPrompt, v.progress, v.isRunning, v.confirmOpen, v.liveDevice,
        v.awaitingAdbAuth, v.connectError], [null, null, false, false, null, false, null]);
    });
  });

  it("drops session without resetting view and stops checking after cleanup", async () => {
    const dev = createFakeDevice(TEST_PRODUCT_ID, "SER-CLEAN");
    const active = createFakeSession({ usbDevice: dev });
    const h = createHarness({ connectAuthorizedUsbSession: async () => null });
    const abortCtrl = new AbortController();
    const checkpointArgs: Array<boolean | undefined> = [];
    await withUsb(createFakeUsb([dev]), async () => {
      await probeTimes(h.ctx, MAX_AUTO_CONNECT_ATTEMPTS);
      assert.equal(h.authorizedCalls.length, MAX_AUTO_CONNECT_ATTEMPTS);
      Object.assign(h.ctx, {
        session: active.session, abort: abortCtrl, confirmPlanKey: "pending",
        checkpoint: (aborted?: boolean) => checkpointArgs.push(aborted),
      });
      h.ctx.setRunning(true);
      h.ctx.patchView({ confirmOpen: true, connectError: "keep-me" });
      stopExecutionAndDropSession(h.ctx, false);
      assert.deepEqual([h.getView().confirmOpen, h.getView().connectError,
        abortCtrl.signal.aborted, checkpointArgs, active.closedCount()],
      [true, "keep-me", true, [true], 1]);
      cleanupExecutionContext(h.ctx);
      assert.equal(h.ctx.unmountAbort.signal.aborted, true);
      await probeAuthorizedDevices(h.ctx, () => true);
      assert.equal(h.authorizedCalls.length, MAX_AUTO_CONNECT_ATTEMPTS);
    });
  });

  it("checks on mount, re-checks after busy connect or reboot, and handles connect", async () => {
    const devA = createFakeDevice(TEST_PRODUCT_ID);
    const devB = createFakeDevice(ALT_PRODUCT_ID);
    const devC = createFakeDevice(TEST_PRODUCT_ID + 2);
    const blocker = Promise.withResolvers<ConnectedUsbSession | null>();
    const sessionB = createFakeSession({ usbDevice: devB });
    const sessionC = createFakeSession({ usbDevice: devC, mode: "fastbootd" });
    const harness = createHarness({
      connectAuthorizedUsbSession: (device) => device === devA
        ? blocker.promise : Promise.resolve(device === devB ? sessionB.session : sessionC.session),
    });
    await withListeners(harness, async (fakeUsb) => {
      const pending = connectAuthorizedSession(harness.ctx, devA);
      fakeUsb.devices = [devB];
      fakeUsb.emit("connect", devB);
      blocker.resolve(null);
      await pending;
      await flushMicrotasks();
      assert.deepEqual([harness.ctx.session, harness.getView().liveDevice?.mode,
        harness.selectedUsb], [sessionB.session, "fastboot", ["cheetah"]]);
      harness.ctx.session = null;
      harness.ctx.rebootAbort = new AbortController();
      fakeUsb.devices = [devC];
      fakeUsb.emit("connect", devC);
      await flushMicrotasks();
      assert.equal(harness.ctx.session, null);
      harness.ctx.rebootAbort = null;
      harness.ctx.onUsbIdle?.(true);
      await flushMicrotasks();
      assert.deepEqual([harness.ctx.session, harness.getView().liveDevice?.mode],
        [sessionC.session, "fastbootd"]);
      await probeAuthorizedDevices(harness.ctx);
      assert.equal(harness.authorizedCalls.length, 3);
    });
  });

  it("queues onConnect during getDevices check without concurrent connect", async () => {
    const devA = createFakeDevice(TEST_PRODUCT_ID);
    const devB = createFakeDevice(ALT_PRODUCT_ID);
    const devicesBlocker = Promise.withResolvers<USBDevice[]>();
    const failBlocker = Promise.withResolvers<ConnectedUsbSession | null>();
    let calls = 0;
    const sessionA = createFakeSession({ usbDevice: devA });
    const harness = createHarness({
      connectAuthorizedUsbSession: (device) =>
        device === devA ? Promise.resolve(sessionA.session) : failBlocker.promise,
    });
    await withListeners(harness, async (fakeUsb) => {
      fakeUsb.emit("connect", devA);
      assert.equal(harness.authorizedCalls.length, 0);
      devicesBlocker.resolve([devA]);
      await flushMicrotasks();
      assert.deepEqual([harness.authorizedCalls.length, harness.ctx.session],
        [1, sessionA.session]);
      harness.ctx.session = null;
      fakeUsb.emit("connect", devB);
      fakeUsb.emit("connect", devB);
      failBlocker.resolve(Promise.reject(CLAIM_ERROR));
      await flushMicrotasks();
      assert.deepEqual([harness.authorizedCalls.length, harness.getView().connectError],
        [2, CLAIM_ERROR.message]);
    }, (usb) => {
      usb.getDevices = () => (++calls === 1 ? devicesBlocker.promise : Promise.resolve([devB]));
    });
  });

  it("preserves connectError across null checks and clears it on active disconnect", async () => {
    const badDev = createFakeDevice(TEST_PRODUCT_ID);
    const mtpDev = createFakeDevice(ALT_PRODUCT_ID);
    const okDev = createFakeDevice(TEST_PRODUCT_ID + 2);
    const active = createFakeSession({ usbDevice: okDev });
    const harness = createHarness({ connectAuthorizedUsbSession: failOnDevice(badDev) });
    await withListeners(harness, async (fakeUsb) => {
      await flushMicrotasks();
      assert.deepEqual([harness.authorizedCalls, harness.getView().connectError],
        [[badDev, mtpDev], CLAIM_ERROR.message]);
      await emitAndFlush(fakeUsb, "connect", mtpDev);
      assert.equal(harness.getView().connectError, CLAIM_ERROR.message);
      harness.ctx.session = active.session;
      harness.ctx.patchView({ liveDevice: active.session.info, connectError: "stale" });
      await emitAndFlush(fakeUsb, "disconnect", okDev);
      assert.deepEqual([harness.ctx.session, harness.getView().liveDevice,
        harness.getView().connectError], [null, null, null]);
    }, (usb) => { usb.devices = [badDev, mtpDev]; });
  });

  it("suppresses matching error logs only during background reprobes", async () => {
    const dev = createFakeDevice(TEST_PRODUCT_ID, "SER-SUPP");
    const observed: boolean[] = [];
    const harness = createHarness({
      connectAuthorizedUsbSession: async () => {
        observed.push(
          shouldSuppressConnectErrorLog(harness.ctx, "error", CLAIM_ERROR.message),
          shouldSuppressConnectErrorLog(harness.ctx, "warn", CLAIM_ERROR.message),
          shouldSuppressConnectErrorLog(harness.ctx, "error", "Different failure")
        );
        throw CLAIM_ERROR;
      },
    });
    harness.ctx.lastConnectError = CLAIM_ERROR.message;
    assert.equal(shouldSuppressConnectErrorLog(harness.ctx, "error", CLAIM_ERROR.message), false);
    await withUsb(createFakeUsb([dev]), async () => {
      await reprobeAuthorizedAfterError(harness.ctx);
      assert.deepEqual(observed, [true, false, false]);
      assert.equal(shouldSuppressConnectErrorLog(harness.ctx, "error", CLAIM_ERROR.message), false);
      harness.ctx.lastConnectError = "   ";
      await reprobeAuthorizedAfterError(harness.ctx);
      assert.equal(harness.authorizedCalls.length, 1);
    });
  });

  it("caps auto-connect retries until reset across single and multiple devices", async () => {
    const dev1 = createFakeDevice(TEST_PRODUCT_ID, "SER1");
    const harness = createHarness({
      connectAuthorizedUsbSession: async () => { throw CLAIM_ERROR; },
    });
    harness.ctx.lastConnectError = CLAIM_ERROR.message;
    await withUsb(createFakeUsb([dev1]), async () => {
      assert.equal(MAX_AUTO_CONNECT_ATTEMPTS, 3);
      await probeAuthorizedDevices(harness.ctx);
      for (let i = 0; i < 3; i += 1) await reprobeAuthorizedAfterError(harness.ctx);
      await probeAuthorizedDevices(harness.ctx);
      assert.equal(harness.authorizedCalls.length, MAX_AUTO_CONNECT_ATTEMPTS);
      resetAutoConnectAttempts(harness.ctx);
      await reprobeAuthorizedAfterError(harness.ctx);
      await probeTimes(harness.ctx, 2);
      await reprobeAuthorizedAfterError(harness.ctx);
      assert.equal(harness.authorizedCalls.length, MAX_AUTO_CONNECT_ATTEMPTS * 2);
    });
    const devs = [
      createFakeDevice(TEST_PRODUCT_ID, "SER1"), createFakeDevice(ALT_PRODUCT_ID, "SER2"),
      createFakeDevice(TEST_PRODUCT_ID + 2, "SER3"), createFakeDevice(TEST_PRODUCT_ID + 3, "SER4"),
    ];
    const multi = createHarness({ connectAuthorizedUsbSession: failOnDevice(devs[1]) });
    await withUsb(createFakeUsb(devs), async () => {
      await probeTimes(multi.ctx, 2);
      assert.equal(countDeviceCalls(multi.authorizedCalls, devs[1]), 2);
      await probeTimes(multi.ctx, 2);
      assert.deepEqual(devs.map((d) => countDeviceCalls(multi.authorizedCalls, d)),
        Array(4).fill(MAX_AUTO_CONNECT_ATTEMPTS));
    });
  });

  it("caps connect events independently per serial and productId", async () => {
    const devA = createFakeDevice(TEST_PRODUCT_ID, "SER1");
    const devS2 = createFakeDevice(TEST_PRODUCT_ID, "SER2");
    const devP2 = createFakeDevice(ALT_PRODUCT_ID, "SER2");
    const h1 = createHarness({ connectAuthorizedUsbSession: async () => null });
    const overCap = MAX_AUTO_CONNECT_ATTEMPTS + 2;
    await withListeners(h1, async (usb) => {
      await flushMicrotasks();
      for (let i = 0; i < overCap; i += 1) await emitAndFlush(usb, "connect", devA);
      await emitAndFlush(usb, "connect", devS2);
      assert.deepEqual([h1.authorizedCalls.length, h1.authorizedCalls.at(-1)],
        [MAX_AUTO_CONNECT_ATTEMPTS + 1, devS2]);
      for (let i = 0; i < overCap; i += 1) await emitAndFlush(usb, "connect", devS2);
      await emitAndFlush(usb, "connect", devP2);
      assert.deepEqual([h1.authorizedCalls.length, h1.authorizedCalls.at(-1)],
        [MAX_AUTO_CONNECT_ATTEMPTS * 2 + 1, devP2]);
    });
    const h2 = createHarness({ connectAuthorizedUsbSession: async () => null });
    const altB = createFakeDevice(ALT_PRODUCT_ID, "SER1");
    await withListeners(h2, async (usb) => {
      await flushMicrotasks();
      for (let i = 0; i < overCap; i += 1) {
        await emitAndFlush(usb, "connect", devA);
        await emitAndFlush(usb, "connect", altB);
      }
      assert.deepEqual([countDeviceCalls(h2.authorizedCalls, devA),
        countDeviceCalls(h2.authorizedCalls, altB), h2.authorizedCalls.length],
      [MAX_AUTO_CONNECT_ATTEMPTS, MAX_AUTO_CONNECT_ATTEMPTS, MAX_AUTO_CONNECT_ATTEMPTS * 2]);
    });
  });

  it("flushes queued connect after null reprobe and clears it after success", async () => {
    const devA = createFakeDevice(TEST_PRODUCT_ID, "SER1");
    const devB = createFakeDevice(ALT_PRODUCT_ID, "SER2");
    const pendingA = Promise.withResolvers<ConnectedUsbSession | null>();
    const sessionB = createFakeSession({ usbDevice: devB });
    const h1 = createHarness({
      connectAuthorizedUsbSession: (d) =>
        d === devA ? pendingA.promise : Promise.resolve(sessionB.session),
    });
    await withListeners(h1, async (usb) => {
      await flushMicrotasks();
      const reprobe = startReprobe(h1.ctx, usb, [devA]);
      await flushMicrotasks();
      usb.devices = [devA, devB];
      usb.emit("connect", devB);
      assert.deepEqual(h1.authorizedCalls, [devA]);
      pendingA.resolve(null);
      await reprobe;
      await flushMicrotasks(12);
      assert.deepEqual([h1.ctx.session, h1.authorizedCalls],
        [sessionB.session, [devA, devA, devB]]);
    });
    const pendingA2 = Promise.withResolvers<ConnectedUsbSession | null>();
    const sessionA2 = createFakeSession({ usbDevice: devA });
    let getDevicesCalls = 0;
    const h2 = createHarness({
      connectAuthorizedUsbSession: (d) => d === devA ? pendingA2.promise : Promise.resolve(null),
    });
    await withListeners(h2, async (usb) => {
      await flushMicrotasks();
      const reprobe = startReprobe(h2.ctx, usb, [devA, devB]);
      await flushMicrotasks();
      usb.emit("connect", devB);
      pendingA2.resolve(sessionA2.session);
      await reprobe;
      await flushMicrotasks();
      assert.deepEqual([h2.ctx.session, h2.authorizedCalls], [sessionA2.session, [devA]]);
      const callsAfterCheck = getDevicesCalls;
      await emitAndFlush(usb, "disconnect", devA);
      h2.ctx.onUsbIdle?.(true);
      await flushMicrotasks();
      assert.deepEqual([h2.ctx.session, getDevicesCalls], [null, callsAfterCheck]);
    }, (usb) => {
      usb.getDevices = async () => {
        getDevicesCalls += 1;
        return [...usb.devices];
      };
    });
  });

  it("evicts oldest tracked device key after 64 devices and handles USB errors", async () => {
    const first = createFakeDevice(TEST_PRODUCT_ID, "SER-00");
    const others = Array.from(
      { length: 64 }, (_, i) => createFakeDevice(TEST_PRODUCT_ID, `SER-${i + 1}`));
    const h = createHarness({ connectAuthorizedUsbSession: async () => null });
    const usb = createFakeUsb([first]);
    await withUsb(usb, async () => {
      await probeTimes(h.ctx, MAX_AUTO_CONNECT_ATTEMPTS);
      assert.equal(countDeviceCalls(h.authorizedCalls, first), MAX_AUTO_CONNECT_ATTEMPTS);
      usb.devices = others;
      await probeAuthorizedDevices(h.ctx);
      usb.devices = [first];
      await probeAuthorizedDevices(h.ctx);
      assert.equal(countDeviceCalls(h.authorizedCalls, first), MAX_AUTO_CONNECT_ATTEMPTS + 1);
    });
    const clean = createHarness({ connectAuthorizedUsbSession: async () => null });
    await withUsb(undefined, () => probeAuthorizedDevices(clean.ctx));
    const brokenUsb = createFakeUsb();
    brokenUsb.getDevices = () => Promise.reject(new Error("USB enumeration failed"));
    await withUsb(brokenUsb, () => probeAuthorizedDevices(clean.ctx));
    assert.equal(clean.authorizedCalls.length, 0);
  });

  it("stops an in-flight probe when pagehide runs during getDevices or connect", async () => {
    const devA = createFakeDevice(TEST_PRODUCT_ID, "SER-HIDE-A");
    const devB = createFakeDevice(ALT_PRODUCT_ID, "SER-HIDE-B");
    const devicesBlocker = Promise.withResolvers<USBDevice[]>();
    const h1 = createHarness();
    await withListeners(h1, async (_usb, emitHide) => {
      emitHide();
      devicesBlocker.resolve([devA, devB]);
      await flushMicrotasks();
      assert.deepEqual([h1.authorizedCalls, h1.ctx.session], [[], null]);
    }, (usb) => { usb.getDevices = () => devicesBlocker.promise; });
    const connectBlocker = Promise.withResolvers<ConnectedUsbSession | null>();
    const h2 = createHarness({
      connectAuthorizedUsbSession: async (d) => (d === devA ? connectBlocker.promise : null),
    });
    await withListeners(h2, async (usb, emitHide) => {
      await flushMicrotasks();
      const reprobe = startReprobe(h2.ctx, usb, [devA, devB]);
      await flushMicrotasks();
      emitHide();
      connectBlocker.resolve(null);
      await reprobe;
      await flushMicrotasks();
      assert.deepEqual([h2.authorizedCalls, h2.ctx.session], [[devA], null]);
    });
  });
});
