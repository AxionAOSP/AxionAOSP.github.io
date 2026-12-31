// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { AdbWebUsbClient } from "@/lib/flasher/adbTransport";
import { FastbootWebUsbClient } from "@/lib/flasher/fastbootTransport";
import type { LiveDeviceInfo, UsbConnectionMode } from "@/lib/flasher/types";
import { UsbInterfaceClaimError, type ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import {
  canConnectUsb, connectAuthorizedSession, connectUsbSession, disconnectUsbSession,
  isCommandBlocked, releaseSession, syncCatalogFromLiveDevice,
  type ExecutionActionContext, type FlasherExecutionCatalog, type FlasherExecutionDeps,
} from "./flasherExecutionActions";

type Counts = {
  closed: number;
};
interface FakeOpts {
  kind?: "fastboot" | "adb" | "none";
  mode?: UsbConnectionMode;
  usbDevice?: USBDevice;
  codename?: string;
  product?: string;
  closeImpl?: () => Promise<void>;
}
const TEST_USB = { vid: 0x18d1, pid: 0x4ee0, altPid: 0x4ee1 };
const CLAIM_ERR = new UsbInterfaceClaimError("Unable to claim USB interface.");
const noop = () => undefined;
const noopAsync = async (): Promise<void> => undefined;
const createDeferred = <T>() => Promise.withResolvers<T>();
const createMockUsbDevice = (productId = TEST_USB.pid): USBDevice => ({
  vendorId: TEST_USB.vid, productId, deviceClass: 0, deviceSubclass: 0, deviceProtocol: 0,
  manufacturerName: "Test", productName: "Device", serialNumber: "SER123", configuration: null,
  configurations: [], opened: true, open: noopAsync, close: noopAsync, reset: noopAsync,
  selectConfiguration: noopAsync, claimInterface: noopAsync, releaseInterface: noopAsync,
  selectAlternateInterface: noopAsync, clearHalt: noopAsync,
  transferIn: async () => ({ status: "ok", data: new DataView(new ArrayBuffer(0)) }),
  transferOut: async () => ({ bytesWritten: 0, status: "ok" }),
});
const MOCK_USB_DEVICE = createMockUsbDevice();
const makeInfo = (
  mode: UsbConnectionMode = "fastboot", codename = "cheetah", product = ""
): LiveDeviceInfo => {
  const base = buildLiveDeviceInfoFromProps(
    mode, "SER123", codename ? { "ro.product.device": codename } : {}
  );
  return product ? { ...base, product } : base;
};
function makeFakeSession(options?: FakeOpts) {
  const { kind = "fastboot", mode, usbDevice = MOCK_USB_DEVICE } = options ?? {};
  const info = makeInfo(mode, options?.codename ?? "cheetah", options?.product ?? "");
  const counts: Counts = { closed: 0 };
  let closed = false;
  const session: ConnectedUsbSession = {
    kind: kind === "adb" ? "adb" : "fastboot", usbDevice, info,
    fastboot: kind === "fastboot" ? new FastbootWebUsbClient(usbDevice) : undefined,
    adb: kind === "adb" ? new AdbWebUsbClient(usbDevice) : undefined,
    get isClosed() {
      return closed;
    },
    close: async () => {
      closed = true;
      counts.closed += 1;
      await options?.closeImpl?.();
    },
  };
  return { session, counts };
}
interface HarnessState {
  alive: boolean;
  running: boolean;
  waitingCheckpoint: boolean;
  awaitingAdbAuth: boolean;
  liveDevice: LiveDeviceInfo | null;
  connectError: string | null;
  logs: string[];
  selectedUsb: string[];
  connectCalls: number;
  authorizedCalls: number;
  reconnectCalls: number;
  forgotten: USBDevice[];
}
const BASE_DEPS = {
  executePlan: async () => ({ succeeded: true }), isWebUsbSupported: () => true,
  getWebUsbUnsupportedReason: () => null, rebootReconnectDelayMs: 0,
};
const makeCatalog = (selected: string[]): FlasherExecutionCatalog => ({
  autoSelectUsbDevice: (codename, fallback) =>
    selected.push(fallback ? `${codename}|${fallback}` : codename),
  mode: "ota-update",
  flavor: "GMS", activeBundle: null, activeCdnFile: null, effectiveRelease: null,
  isBundleBlocked: false, setFailedDeltaIds: noop, setSelectedCdnFile: noop, setMode: noop,
  setFlavor: noop, setPreferDelta: noop, setLocalPackages: noop,
});
function createHarness(deps?: Partial<FlasherExecutionDeps>, onLog?: (msg: string) => void) {
  const state: HarnessState = {
    alive: true, running: false, waitingCheckpoint: false, awaitingAdbAuth: false,
    liveDevice: null, connectError: null, logs: [], selectedUsb: [],
    connectCalls: 0, authorizedCalls: 0, reconnectCalls: 0, forgotten: [],
  };
  const unmount = new AbortController();
  const requestSession = deps?.requestUsbSession ?? (async () => makeFakeSession().session);
  const connectAuthorized = deps?.connectAuthorizedUsbSession ?? (async () => null);
  const reconnectSession = deps?.reconnectUsbSession ?? (async () => null);
  const forgetDevice = deps?.forgetUsbDevice ?? noopAsync;
  const ctx: ExecutionActionContext = {
    connecting: false, session: null, connectAbort: null, activeCommandAbort: null,
    rebootAbort: null, unmountSignal: unmount.signal, catalog: makeCatalog(state.selectedUsb),
    deps: {
      ...BASE_DEPS, ...deps,
      requestUsbSession: (...args) => {
        state.connectCalls += 1;
        return requestSession(...args);
      },
      connectAuthorizedUsbSession: (...args) => {
        state.authorizedCalls += 1;
        return connectAuthorized(...args);
      },
      reconnectUsbSession: (...args) => {
        state.reconnectCalls += 1;
        return reconnectSession(...args);
      },
      forgetUsbDevice: (device) => {
        state.forgotten.push(device);
        return forgetDevice(device);
      },
    },
    isRunning: () => state.running, isWaitingCheckpoint: () => state.waitingCheckpoint,
    alive: () => state.alive,
    patch: (next) => {
      state.liveDevice = "liveDevice" in next ? (next.liveDevice ?? null) : state.liveDevice;
      if ("awaitingAdbAuth" in next) state.awaitingAdbAuth = Boolean(next.awaitingAdbAuth);
      if ("connectError" in next) state.connectError = next.connectError ?? null;
    },
    log: (level, message) => {
      state.logs.push(`${level}:${message}`);
      onLog?.(message);
    },
  };
  return { ctx, state, unmount };
}
const seq = <T,>(items: Array<() => Promise<T>>) => {
  let index = 0;
  return () => items[index++]();
};

describe("flasherExecutionActions", () => {
  it("handles checkpoint connect and discards stale connect after checkpoint", async () => {
    const first = makeFakeSession({ mode: "adb-sideload", kind: "adb" });
    const late = makeFakeSession({ mode: "adb-device", kind: "adb" });
    const deferred = createDeferred<ConnectedUsbSession>();
    let onAuthCb: (() => void) | undefined;
    const { ctx, state } = createHarness({
      requestUsbSession: (_label, onAuth) => {
        onAuthCb = onAuth;
        return state.connectCalls === 1 ? Promise.resolve(first.session) : deferred.promise;
      },
    });
    state.running = true;
    await connectUsbSession(ctx);
    assert.equal(ctx.session, null);
    state.waitingCheckpoint = true;
    await connectUsbSession(ctx);
    assert.equal(ctx.session, first.session);
    const pending = connectUsbSession(ctx);
    state.waitingCheckpoint = false;
    onAuthCb?.();
    assert.equal(state.awaitingAdbAuth, false);
    deferred.resolve(late.session);
    await pending;
    assert.deepEqual([ctx.session, late.counts.closed], [first.session, 1]);
  });
  it("preserves session on picker cancel and clears closed same-device session", async () => {
    const existing = makeFakeSession();
    const { ctx, state } = createHarness({
      requestUsbSession: async () => {
        if (state.connectCalls === 1) throw new DOMException("Cancelled", "NotFoundError");
        await existing.session.close();
        throw new Error("USB handshake failed");
      },
    });
    ctx.session = existing.session;
    state.liveDevice = existing.session.info;
    await connectUsbSession(ctx);
    assert.deepEqual([ctx.session, existing.counts.closed], [existing.session, 0]);
    await connectUsbSession(ctx);
    assert.deepEqual([ctx.session, state.liveDevice,
      state.logs.includes("error:USB handshake failed")], [null, null, true]);
  });
  it("aborts in-flight connect on disconnect and closes late session on unmount", async () => {
    let deferred = createDeferred<ConnectedUsbSession>();
    let signalRef: AbortSignal | undefined;
    const { ctx, state, unmount } = createHarness({
      requestUsbSession: (_label, _onAuth, signal) => {
        signalRef = signal;
        return deferred.promise;
      },
    });
    const lateA = makeFakeSession();
    const lateB = makeFakeSession();
    const first = connectUsbSession(ctx);
    await disconnectUsbSession(ctx);
    assert.equal(signalRef?.aborted, true);
    deferred.resolve(lateA.session);
    await first;
    deferred = createDeferred<ConnectedUsbSession>();
    const second = connectUsbSession(ctx);
    state.alive = false;
    unmount.abort();
    deferred.resolve(lateB.session);
    await second;
    assert.deepEqual([ctx.session, lateA.counts.closed, lateB.counts.closed], [null, 1, 1]);
  });
  it("replaces cross-device session, auto-selects codename, and survives release", async () => {
    const closeGate = createDeferred<void>();
    const first = makeFakeSession();
    const third = makeFakeSession({ mode: "fastbootd" });
    const second = makeFakeSession({
      mode: "adb-device", kind: "adb",
      usbDevice: createMockUsbDevice(TEST_USB.altPid), closeImpl: () => closeGate.promise,
    });
    const { ctx, state } = createHarness({
      requestUsbSession: async () => (state.connectCalls === 1 ? second.session : third.session),
    });
    ctx.session = first.session;
    await connectUsbSession(ctx);
    assert.deepEqual([first.counts.closed, state.selectedUsb], [1, ["cheetah"]]);
    const releasing = releaseSession(ctx, second.session);
    await connectUsbSession(ctx);
    closeGate.resolve();
    await releasing;
    assert.deepEqual([ctx.session, state.liveDevice?.mode], [third.session, "fastbootd"]);
  });
  it("guards disconnect across deferred close/forget and skips stale forget", async () => {
    const order: string[] = [];
    const dev = createMockUsbDevice(TEST_USB.altPid);
    const closeGate = createDeferred<void>();
    const forgetGate = createDeferred<void>();
    const staleGate = createDeferred<void>();
    const active = makeFakeSession({
      usbDevice: dev,
      closeImpl: () => closeGate.promise.then(() => {
        order.push("close");
      }),
    });
    const reopened = makeFakeSession({ usbDevice: dev });
    const stale = makeFakeSession({ usbDevice: dev, closeImpl: () => staleGate.promise });
    const { ctx, state } = createHarness({
      connectAuthorizedUsbSession: async () => reopened.session,
      forgetUsbDevice: () => forgetGate.promise.then(() => {
        order.push("forget");
      }),
    });
    ctx.session = active.session;
    state.running = true;
    await disconnectUsbSession(ctx);
    assert.equal(ctx.session, active.session);
    state.running = false;
    const pending = disconnectUsbSession(ctx);
    assert.deepEqual([canConnectUsb(ctx), isCommandBlocked(ctx)], [false, true]);
    await connectUsbSession(ctx);
    assert.equal(await connectAuthorizedSession(ctx, dev), false);
    closeGate.resolve();
    await Promise.resolve();
    assert.equal(canConnectUsb(ctx), false);
    forgetGate.resolve();
    await pending;
    assert.deepEqual([order, state.connectCalls, state.authorizedCalls, state.forgotten],
      [["close", "forget"], 0, 0, [dev]]);
    assert.ok(state.logs.includes("info:Disconnected phone."));
    assert.equal(await connectAuthorizedSession(ctx, dev), true);
    ctx.session = stale.session;
    const stalePending = disconnectUsbSession(ctx);
    ctx.session = reopened.session;
    staleGate.resolve();
    await stalePending;
    assert.deepEqual([ctx.session, state.forgotten.length], [reopened.session, 1]);
  });
  it("connects authorized sessions and forwards product fallback to catalog", async () => {
    const dev = createMockUsbDevice(TEST_USB.altPid);
    const productOnly = makeFakeSession({ usbDevice: dev, codename: "", product: "lynx" });
    const distinct = makeFakeSession({
      usbDevice: dev, codename: "cheetah_v2", product: "cheetah",
    });
    const { ctx, state } = createHarness({
      connectAuthorizedUsbSession: seq<ConnectedUsbSession | null>([
        async () => null,
        async () => Promise.reject(new DOMException("Aborted", "AbortError")),
        async () => Promise.reject(new Error("claim failed")),
        async () => productOnly.session,
      ]),
    });
    const outcomes = [];
    for (let index = 0; index < 5; index += 1) {
      outcomes.push(await connectAuthorizedSession(ctx, dev));
    }
    assert.deepEqual([outcomes, state.authorizedCalls, ctx.session, state.selectedUsb],
      [[false, false, false, true, false], 4, productOnly.session, ["lynx"]]);
    assert.deepEqual(
      state.logs.filter((entry) => entry.startsWith("error:")),
      ["error:claim failed"],
    );
    syncCatalogFromLiveDevice(ctx, makeInfo("fastbootd", "", "husky"));
    syncCatalogFromLiveDevice(ctx, distinct.session.info);
    assert.deepEqual(state.selectedUsb, ["lynx", "husky", "cheetah_v2|cheetah"]);
  });
  it("tracks connectError across failures, picker cancel, success, and disconnect", async () => {
    const connected = makeFakeSession();
    const idleFlags: Array<boolean | undefined> = [];
    const { ctx, state } = createHarness({
      requestUsbSession: seq<ConnectedUsbSession>([
        async () => Promise.reject(CLAIM_ERR),
        async () => Promise.reject({ name: "NotFoundError", message: "No device selected." }),
        async () => Promise.reject(CLAIM_ERR),
        async () => connected.session,
      ]),
    });
    ctx.onUsbIdle = (flush) => {
      idleFlags.push(flush);
    };
    await connectUsbSession(ctx);
    assert.equal(state.connectError, CLAIM_ERR.message);
    await connectUsbSession(ctx);
    assert.equal(state.connectError, null);
    await connectUsbSession(ctx);
    assert.equal(state.connectError, CLAIM_ERR.message);
    await connectUsbSession(ctx);
    assert.deepEqual([ctx.session, state.connectError], [connected.session, null]);
    state.connectError = "stale";
    await disconnectUsbSession(ctx);
    assert.deepEqual([ctx.session, state.connectError, idleFlags],
      [null, null, [false, true, false, true]]);
  });
  it("rejects disconnected sessions cleanly without adopting a zombie session", async () => {
    const dev = createMockUsbDevice(TEST_USB.altPid);
    const zombieReq = makeFakeSession({ mode: "disconnected", usbDevice: dev });
    const zombieAuth = makeFakeSession({ mode: "disconnected", usbDevice: dev });
    const idleFlags: Array<boolean | undefined> = [];
    const { ctx, state } = createHarness({
      requestUsbSession: async () => zombieReq.session,
      connectAuthorizedUsbSession: async () => zombieAuth.session,
    });
    ctx.onUsbIdle = (flush) => {
      idleFlags.push(flush);
    };
    await connectUsbSession(ctx);
    assert.deepEqual([ctx.session, state.liveDevice, zombieReq.counts.closed], [null, null, 1]);
    assert.equal(
      state.connectError,
      "Phone did not finish connecting. Replug the cable and try again.",
    );
    const authOk = await connectAuthorizedSession(ctx, dev);
    assert.deepEqual([authOk, ctx.session, zombieAuth.counts.closed, idleFlags],
      [false, null, 1, [false, false]]);
    assert.equal(state.logs.filter((entry) => entry.startsWith("success:")).length, 0);
  });
  it("preserves connectError on null authorized probe until ADB auth or connect", async () => {
    const badDev = createMockUsbDevice(TEST_USB.pid);
    const mtpDev = createMockUsbDevice(TEST_USB.altPid);
    const adbDev = createMockUsbDevice(TEST_USB.pid + 2);
    const adbGate = createDeferred<ConnectedUsbSession | null>();
    let authCb: (() => void) | undefined;
    const { ctx, state } = createHarness({
      connectAuthorizedUsbSession: (dev, _log, onAuth) => {
        if (dev === badDev) return Promise.reject(CLAIM_ERR);
        if (dev === mtpDev) return Promise.resolve(null);
        authCb = onAuth;
        return adbGate.promise;
      },
    });
    assert.equal(await connectAuthorizedSession(ctx, badDev), false);
    assert.equal(state.connectError, CLAIM_ERR.message);
    assert.equal(await connectAuthorizedSession(ctx, mtpDev), false);
    assert.equal(state.connectError, CLAIM_ERR.message);
    const pending = connectAuthorizedSession(ctx, adbDev);
    assert.equal(state.connectError, CLAIM_ERR.message);
    authCb?.();
    assert.deepEqual([state.awaitingAdbAuth, state.connectError], [true, null]);
    adbGate.resolve(null);
    await pending;
    assert.deepEqual([state.awaitingAdbAuth, state.connectError], [false, null]);
  });
  it("clears connectError on cross-device failure while active, keeps same-device failure",
    async () => {
      const devA = createMockUsbDevice(TEST_USB.pid);
      const devB = createMockUsbDevice(TEST_USB.altPid);
      const active = makeFakeSession({ usbDevice: devA });
      const zombie = makeFakeSession({ mode: "disconnected", usbDevice: devB });
      const { ctx, state } = createHarness({
        requestUsbSession: seq<ConnectedUsbSession>([
          async () => Promise.reject(new UsbInterfaceClaimError("Unable to claim second device.")),
          async () => zombie.session,
          async () => {
            await active.session.close();
            throw new Error("Same-device handshake failed");
          },
        ]),
      });
      ctx.session = active.session;
      state.liveDevice = active.session.info;
      await connectUsbSession(ctx);
      assert.deepEqual([ctx.session, state.liveDevice, state.connectError],
        [active.session, active.session.info, null]);
      assert.ok(state.logs.includes("error:Unable to claim second device."));
      await connectUsbSession(ctx);
      assert.deepEqual([ctx.session, state.liveDevice, state.connectError, zombie.counts.closed],
        [active.session, active.session.info, null, 1]);
      await connectUsbSession(ctx);
      assert.deepEqual([ctx.session, state.liveDevice, state.connectError],
        [null, null, "Same-device handshake failed"]);
      const fresh = makeFakeSession({ usbDevice: devA });
      ctx.session = fresh.session;
      state.liveDevice = fresh.session.info;
      state.connectError = "stale";
      await releaseSession(ctx, fresh.session);
      assert.deepEqual([ctx.session, state.liveDevice, state.connectError], [null, null, null]);
    });
  it("resets auto-connect on disconnect only when not running", async () => {
    const active = makeFakeSession();
    const { ctx, state } = createHarness();
    let resets = 0;
    ctx.onAutoConnectReset = () => { resets += 1; };
    ctx.session = active.session;
    state.running = true;
    await disconnectUsbSession(ctx);
    assert.deepEqual([resets, ctx.session], [0, active.session]);
    state.running = false;
    await disconnectUsbSession(ctx);
    assert.deepEqual([resets, ctx.session], [1, null]);
    await disconnectUsbSession(ctx);
    assert.equal(resets, 2);
  });

  it("adopts next session synchronously before closing previous cross-device session", async () => {
    const devA = createMockUsbDevice(TEST_USB.pid);
    const devB = createMockUsbDevice(TEST_USB.altPid);
    const closeWait = createDeferred<void>();
    const closeStarted = createDeferred<void>();
    const first = makeFakeSession({
      usbDevice: devA,
      closeImpl: () => {
        closeStarted.resolve();
        return closeWait.promise;
      },
    });
    const second = makeFakeSession({ usbDevice: devB, mode: "fastbootd", codename: "panther" });
    const { ctx, state, unmount } = createHarness({
      requestUsbSession: async () => second.session,
    });
    ctx.session = first.session;
    state.liveDevice = first.session.info;
    const connecting = connectUsbSession(ctx);
    await closeStarted.promise;
    assert.equal(ctx.session, second.session);
    assert.equal(second.counts.closed, 0);
    state.alive = false;
    unmount.abort();
    closeWait.resolve();
    await connecting;
    assert.deepEqual(
      [ctx.session, first.counts.closed, second.counts.closed],
      [second.session, 1, 0]
    );
  });

  it("ignores stale connect errors when session changes or run starts mid-request", async () => {
    const devA = createMockUsbDevice(TEST_USB.pid);
    const other = makeFakeSession({ usbDevice: devA });
    const reqWait = createDeferred<ConnectedUsbSession>();
    const authWaitA = createDeferred<ConnectedUsbSession>();
    const authWaitB = createDeferred<ConnectedUsbSession>();
    const idleFlags: Array<boolean | undefined> = [];
    const h1 = createHarness({ requestUsbSession: () => reqWait.promise });
    h1.ctx.onUsbIdle = (flush) => idleFlags.push(flush);
    const p1 = connectUsbSession(h1.ctx);
    h1.ctx.session = other.session;
    reqWait.reject(new Error("late request failure"));
    await p1;
    assert.deepEqual([h1.state.connectError, idleFlags.at(-1)], [null, true]);
    assert.ok(!h1.state.logs.includes("error:late request failure"));
    const h2 = createHarness({ connectAuthorizedUsbSession: () => authWaitA.promise });
    h2.ctx.onUsbIdle = (flush) => idleFlags.push(flush);
    const p2 = connectAuthorizedSession(h2.ctx, devA);
    h2.state.running = true;
    h2.state.waitingCheckpoint = false;
    authWaitA.reject(new Error("late auth run failure"));
    await p2;
    assert.deepEqual([h2.state.connectError, idleFlags.at(-1)], [null, true]);
    assert.ok(!h2.state.logs.includes("error:late auth run failure"));
    const h3 = createHarness({ connectAuthorizedUsbSession: () => authWaitB.promise });
    h3.ctx.onUsbIdle = (flush) => idleFlags.push(flush);
    const p3 = connectAuthorizedSession(h3.ctx, devA);
    h3.ctx.session = other.session;
    authWaitB.reject(new Error("late auth swap failure"));
    await p3;
    assert.deepEqual([h3.state.connectError, idleFlags.at(-1)], [null, true]);
    assert.ok(!h3.state.logs.includes("error:late auth swap failure"));
  });

  it("forgets active device on disconnect while an aborted connect is pending", async () => {
    const devA = createMockUsbDevice(TEST_USB.pid);
    const active = makeFakeSession({ usbDevice: devA });
    const late = makeFakeSession({ usbDevice: devA });
    const reqWait = createDeferred<ConnectedUsbSession>();
    let signalRef: AbortSignal | undefined;
    const { ctx, state } = createHarness({
      requestUsbSession: (_log, _onAuth, signal) => {
        signalRef = signal;
        return reqWait.promise;
      },
    });
    ctx.session = active.session;
    state.liveDevice = active.session.info;
    const pendingConnect = connectUsbSession(ctx);
    await disconnectUsbSession(ctx);
    assert.deepEqual(
      [ctx.session, active.counts.closed, state.forgotten, signalRef?.aborted],
      [null, 1, [devA], true]
    );
    assert.ok(state.logs.includes("info:Disconnected phone."));
    reqWait.resolve(late.session);
    await pendingConnect;
    assert.deepEqual([ctx.session, late.counts.closed], [null, 1]);
  });
});
