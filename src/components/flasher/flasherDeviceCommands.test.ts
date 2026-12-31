// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { AdbWebUsbClient } from "@/lib/flasher/adbTransport";
import { FastbootCommandError } from "@/lib/flasher/fastbootHelpers";
import { FastbootWebUsbClient } from "@/lib/flasher/fastbootTransport";
import type { LiveDeviceInfo, UsbConnectionMode } from "@/lib/flasher/types";
import type { ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import {
  cancelSnapshot,
  probeSession,
  rebootDevice,
  sendSessionReboot,
} from "./flasherDeviceCommands";
import {
  disconnectUsbSession,
  isCommandBlocked,
  type ExecutionActionContext,
  type FlasherExecutionCatalog,
  type FlasherExecutionDeps,
} from "./flasherExecutionActions";

interface AutoSelectedDevice {
  codename: string;
  product?: string;
}

interface FakeSessionOptions {
  transport?: "fastboot" | "adb" | "none";
  mode?: UsbConnectionMode;
  codename?: string;
  product?: string;
  closed?: boolean;
  readDevice?: (signal?: AbortSignal) => Promise<LiveDeviceInfo>;
  reboot?: (target: string, signal?: AbortSignal) => Promise<void>;
  cancelSnapshot?: (signal?: AbortSignal) => Promise<void>;
  close?: () => Promise<void>;
}

interface FakeSessionCounts {
  closed: number;
  checked: number;
  cancelled: number;
  rebooted: string[];
}

interface TestState {
  liveDevice: LiveDeviceInfo | null;
  awaitingAdbAuth: boolean;
  connectError: string | null;
  alive: boolean;
  running: boolean;
  idleCalls: number;
  autoSelected: AutoSelectedDevice[];
  logs: string[];
  reconnectCalls: number;
  reconnectModes: UsbConnectionMode[][];
}

const TEST_USB = { vid: 0x18d1, pid: 0x4ee0, longMs: 60_000, fastMs: 2_000 };
const noop = () => undefined;
const noopAsync = async (): Promise<void> => undefined;
const createDeferred = <T>() => Promise.withResolvers<T>();

const MOCK_USB_DEVICE: USBDevice = {
  vendorId: TEST_USB.vid,
  productId: TEST_USB.pid,
  deviceClass: 0,
  deviceSubclass: 0,
  deviceProtocol: 0,
  manufacturerName: "Test",
  productName: "Device",
  serialNumber: "SER123",
  configuration: null,
  configurations: [],
  opened: true,
  open: noopAsync,
  close: noopAsync,
  reset: noopAsync,
  selectConfiguration: noopAsync,
  claimInterface: noopAsync,
  releaseInterface: noopAsync,
  selectAlternateInterface: noopAsync,
  clearHalt: noopAsync,
  transferIn: async () => ({ status: "ok", data: new DataView(new ArrayBuffer(0)) }),
  transferOut: async () => ({ bytesWritten: 0, status: "ok" }),
};

function makeInfo(
  mode: UsbConnectionMode = "fastboot",
  codename = "cheetah",
  product = "",
): LiveDeviceInfo {
  const base = buildLiveDeviceInfoFromProps(
    mode,
    "SER123",
    codename ? { "ro.product.device": codename } : {},
  );
  return product ? { ...base, product } : base;
}

function makeFakeSession(options: FakeSessionOptions = {}): {
  session: ConnectedUsbSession;
  counts: FakeSessionCounts;
} {
  const transport = options.transport ?? "fastboot";
  const info = makeInfo(options.mode ?? "fastboot", options.codename, options.product);
  const counts: FakeSessionCounts = { closed: 0, checked: 0, cancelled: 0, rebooted: [] };
  let closed = options.closed ?? false;
  const runDeviceCheck = async (signal?: AbortSignal) => {
    counts.checked += 1;
    return options.readDevice ? options.readDevice(signal) : info;
  };
  const runReboot = async (target: string, signal?: AbortSignal) => {
    counts.rebooted.push(target);
    if (options.reboot) {
      await options.reboot(target, signal);
    }
  };
  const runCancel = async (signal?: AbortSignal) => {
    counts.cancelled += 1;
    if (options.cancelSnapshot) {
      await options.cancelSnapshot(signal);
    }
  };
  const fastboot =
    transport === "fastboot"
      ? Object.assign(Object.create(FastbootWebUsbClient.prototype) as FastbootWebUsbClient, {
          probeDevice: runDeviceCheck,
          reboot: runReboot,
          cancelSnapshotUpdate: runCancel,
        })
      : undefined;
  const adb =
    transport === "adb"
      ? Object.assign(Object.create(AdbWebUsbClient.prototype) as AdbWebUsbClient, {
          probeDevice: (signal?: AbortSignal) => runDeviceCheck(signal),
          reboot: (target: string) => runReboot(target),
        })
      : undefined;
  const session: ConnectedUsbSession = {
    kind: transport === "adb" ? "adb" : "fastboot",
    usbDevice: MOCK_USB_DEVICE,
    fastboot,
    adb,
    info,
    get isClosed() {
      return closed;
    },
    close: async () => {
      closed = true;
      counts.closed += 1;
      if (options.close) {
        await options.close();
      }
    },
  };
  return { session, counts };
}

function createHarness(
  depOverrides: Partial<FlasherExecutionDeps> = {},
  onLog?: (entry: string) => void,
) {
  const unmount = new AbortController();
  const state: TestState = {
    liveDevice: null,
    awaitingAdbAuth: false,
    connectError: null,
    alive: true,
    running: false,
    idleCalls: 0,
    autoSelected: [],
    logs: [],
    reconnectCalls: 0,
    reconnectModes: [],
  };
  const catalog: FlasherExecutionCatalog = {
    mode: "ota-update",
    flavor: "GMS",
    activeBundle: null,
    activeCdnFile: null,
    effectiveRelease: null,
    isBundleBlocked: false,
    autoSelectUsbDevice: (codename, product) => state.autoSelected.push({ codename, product }),
    setFailedDeltaIds: noop,
    setSelectedCdnFile: noop,
    setMode: noop,
    setFlavor: noop,
    setPreferDelta: noop,
    setLocalPackages: noop,
  };
  const reconnectUsbSession = depOverrides.reconnectUsbSession ?? (async () => null);
  const deps: FlasherExecutionDeps = {
    executePlan: async () => ({ succeeded: true }),
    isWebUsbSupported: () => true,
    getWebUsbUnsupportedReason: () => null,
    rebootReconnectDelayMs: 0,
    requestUsbSession: async () => makeFakeSession().session,
    connectAuthorizedUsbSession: async () => null,
    forgetUsbDevice: noopAsync,
    ...depOverrides,
    reconnectUsbSession: async (modes, log, onAuth, signal) => {
      state.reconnectCalls += 1;
      state.reconnectModes.push(modes);
      return reconnectUsbSession(modes, log, onAuth, signal);
    },
  };
  const ctx: ExecutionActionContext = {
    connecting: false,
    session: null,
    connectAbort: null,
    activeCommandAbort: null,
    rebootAbort: null,
    unmountSignal: unmount.signal,
    deps,
    catalog,
    onUsbIdle: () => {
      state.idleCalls += 1;
    },
    isRunning: () => state.running,
    isWaitingCheckpoint: () => false,
    alive: () => state.alive,
    patch: (next) => {
      if ("liveDevice" in next) state.liveDevice = next.liveDevice ?? null;
      if ("awaitingAdbAuth" in next) state.awaitingAdbAuth = Boolean(next.awaitingAdbAuth);
      if ("connectError" in next) state.connectError = next.connectError ?? null;
    },
    log: (level, message) => {
      const entry = `${level}:${message}`;
      state.logs.push(entry);
      onLog?.(entry);
    },
  };
  return { ctx, state, unmount };
}

describe("flasherDeviceCommands", () => {
  it("checks active session and skips blocked, closed, or missing transports", async () => {
    const refreshed = makeInfo("fastbootd", "panther", "Pixel 7");
    const active = makeFakeSession({ readDevice: async () => refreshed });
    const noTransport = makeFakeSession({ transport: "none" });
    const closed = makeFakeSession({ closed: true });
    const { ctx, state } = createHarness();

    ctx.session = active.session;
    await probeSession(ctx, active.session, "Checked device");
    assert.equal(active.session.info, refreshed);
    assert.equal(state.liveDevice, refreshed);
    assert.deepEqual(state.autoSelected, [{ codename: "panther", product: "Pixel 7" }]);
    assert.ok(state.logs.includes("info:Checked device (fastbootd)."));

    ctx.session = noTransport.session;
    await probeSession(ctx, noTransport.session, "Ignored");
    assert.equal(noTransport.counts.checked, 0);

    ctx.session = closed.session;
    await probeSession(ctx, closed.session, "Closed");
    assert.equal(closed.counts.checked, 0);

    ctx.session = active.session;
    state.running = true;
    await probeSession(ctx, active.session, "Blocked");
    assert.equal(active.counts.checked, 1);
  });

  it("releases session and rethrows when device check fails", async () => {
    const broken = makeFakeSession({
      readDevice: async () => {
        throw new Error("check failed");
      },
    });
    const { ctx, state } = createHarness();
    ctx.session = broken.session;
    state.liveDevice = broken.session.info;

    await assert.rejects(() => probeSession(ctx, broken.session), /check failed/);
    assert.equal(ctx.session, null);
    assert.equal(state.liveDevice, null);
    assert.equal(broken.counts.closed, 1);
  });

  it("forwards AbortSignal during ADB device check", async () => {
    let receivedSignal: AbortSignal | undefined;
    let activeSignal: AbortSignal | undefined;
    const { ctx } = createHarness();
    const adb = makeFakeSession({
      transport: "adb",
      mode: "adb-device",
      readDevice: async (signal) => {
        receivedSignal = signal;
        activeSignal = ctx.activeCommandAbort?.signal;
        return makeInfo("adb-device", "husky");
      },
    });
    ctx.session = adb.session;
    await probeSession(ctx, adb.session);
    assert.ok(receivedSignal instanceof AbortSignal);
    assert.equal(receivedSignal, activeSignal);
  });

  it("maps fastboot sideload reboot to recovery and rejects missing transport", async () => {
    const fastboot = makeFakeSession({ transport: "fastboot" });
    const adb = makeFakeSession({ transport: "adb", mode: "adb-device" });
    const missing = makeFakeSession({ transport: "none" });
    const { ctx, state } = createHarness();

    await sendSessionReboot(fastboot.session, "sideload", ctx.log);
    assert.deepEqual(fastboot.counts.rebooted, ["recovery"]);
    assert.ok(
      state.logs.some((entry) => entry.includes("Rebooting to recovery instead.")),
    );

    const abortController = new AbortController();
    await sendSessionReboot(adb.session, "bootloader", ctx.log, abortController.signal);
    assert.deepEqual(adb.counts.rebooted, ["bootloader"]);

    await assert.rejects(
      () => sendSessionReboot(missing.session, "bootloader", ctx.log),
      /USB transport is unavailable for reboot\./,
    );
  });

  it("warns without a session, reconnects on reboot, and aborts on disconnect", async () => {
    const before = makeFakeSession();
    const after = makeFakeSession({ mode: "adb-device", transport: "adb", codename: "husky" });
    const next = makeFakeSession();
    const waiting = createDeferred<void>();
    let watchLog = false;
    const { ctx, state } = createHarness(
      { reconnectUsbSession: async () => after.session },
      (entry) => {
        if (watchLog && entry.includes("Waiting for phone to reconnect.")) {
          waiting.resolve();
        }
      },
    );

    await rebootDevice(ctx, "system");
    assert.ok(state.logs.includes("warn:Connect a USB device before rebooting."));

    ctx.session = before.session;
    await rebootDevice(ctx, "system");
    assert.equal(before.counts.closed, 1);
    assert.equal(ctx.session, after.session);
    assert.equal(state.liveDevice?.mode, "adb-device");
    assert.deepEqual(state.reconnectModes, [["adb-device"]]);
    assert.ok(state.logs.some((entry) => entry.includes("Reconnected after reboot")));

    ctx.deps.rebootReconnectDelayMs = TEST_USB.longMs;
    ctx.session = next.session;
    watchLog = true;
    const startedAt = performance.now();
    const rebootPromise = rebootDevice(ctx, "sideload");
    await waiting.promise;
    await disconnectUsbSession(ctx);
    await rebootPromise;
    assert.ok(performance.now() - startedAt < TEST_USB.fastMs);
    assert.equal(ctx.rebootAbort, null);
  });

  it("keeps rebootAbort set while closing a disconnected reconnected session", async () => {
    const before = makeFakeSession();
    const closeWait = createDeferred<void>();
    const closeStarted = createDeferred<void>();
    const disconnectedFound = makeFakeSession({
      mode: "disconnected",
      transport: "adb",
      close: async () => {
        closeStarted.resolve();
        await closeWait.promise;
      },
    });
    let checkDuringCloseCalls = 0;
    const { ctx, state } = createHarness({
      reconnectUsbSession: async (_modes, _log, onAuth) => {
        onAuth?.();
        return disconnectedFound.session;
      },
    });
    ctx.session = before.session;
    const rebootPromise = rebootDevice(ctx, "system");
    await closeStarted.promise;
    assert.ok(ctx.rebootAbort !== null);
    assert.equal(isCommandBlocked(ctx), true);
    assert.equal(state.awaitingAdbAuth, false);
    assert.equal(state.idleCalls, 0);
    const competing = makeFakeSession({
      readDevice: async () => {
        checkDuringCloseCalls += 1;
        return makeInfo();
      },
    });
    ctx.session = competing.session;
    await probeSession(ctx, competing.session);
    assert.equal(checkDuringCloseCalls, 0);
    await cancelSnapshot(ctx);
    assert.equal(competing.counts.cancelled, 0);
    await rebootDevice(ctx, "bootloader");
    assert.equal(competing.counts.rebooted.length, 0);
    closeWait.resolve();
    await rebootPromise;
    assert.equal(disconnectedFound.counts.closed, 1);
    assert.equal(ctx.rebootAbort, null);
    assert.equal(isCommandBlocked(ctx), false);
    assert.equal(state.idleCalls, 1);
  });

  it("keeps rebootAbort set while closing a healthy late reconnected session", async () => {
    const before = makeFakeSession();
    const replacement = makeFakeSession({ mode: "adb-device", transport: "adb" });
    const closeWait = createDeferred<void>();
    const closeStarted = createDeferred<void>();
    const lateFound = makeFakeSession({
      mode: "adb-device",
      transport: "adb",
      close: async () => {
        closeStarted.resolve();
        await closeWait.promise;
      },
    });
    const { ctx, state } = createHarness({
      reconnectUsbSession: async () => {
        ctx.session = replacement.session;
        return lateFound.session;
      },
    });
    ctx.session = before.session;
    const rebootPromise = rebootDevice(ctx, "system");
    await closeStarted.promise;
    assert.ok(ctx.rebootAbort !== null);
    assert.equal(isCommandBlocked(ctx), true);
    assert.equal(ctx.session, replacement.session);
    closeWait.resolve();
    await rebootPromise;
    assert.equal(lateFound.counts.closed, 1);
    assert.equal(ctx.session, replacement.session);
    assert.equal(ctx.rebootAbort, null);
    assert.equal(state.idleCalls, 1);
  });

  it("handles cancelSnapshot errors, refresh failures, and command guards", async () => {
    const adb = makeFakeSession({ transport: "adb", mode: "adb-device" });
    const { ctx, state } = createHarness();

    await cancelSnapshot(ctx);
    ctx.session = adb.session;
    await cancelSnapshot(ctx);
    assert.equal(
      state.logs.filter((entry) => entry.includes("cancel a pending system update")).length,
      2,
    );

    const commandErrorSession = makeFakeSession({
      cancelSnapshot: async () => {
        throw new FastbootCommandError("No pending update");
      },
    });
    ctx.session = commandErrorSession.session;
    await cancelSnapshot(ctx);
    assert.equal(ctx.session, commandErrorSession.session);
    assert.equal(commandErrorSession.counts.closed, 0);
    assert.ok(state.logs.includes("error:No pending update"));

    const fatalSession = makeFakeSession({
      cancelSnapshot: async () => {
        throw new Error("USB disconnected");
      },
    });
    ctx.session = fatalSession.session;
    await cancelSnapshot(ctx);
    assert.equal(ctx.session, null);
    assert.equal(fatalSession.counts.closed, 1);
    assert.ok(state.logs.includes("error:USB disconnected"));

    const refreshFailSession = makeFakeSession({
      readDevice: async () => {
        throw new Error("refresh timeout");
      },
    });
    ctx.session = refreshFailSession.session;
    await cancelSnapshot(ctx);
    assert.equal(refreshFailSession.counts.cancelled, 1);
    assert.equal(refreshFailSession.counts.closed, 1);
    assert.ok(state.logs.includes("warn:refresh timeout"));

    const cancelWait = createDeferred<void>();
    const active = makeFakeSession({ cancelSnapshot: () => cancelWait.promise });
    ctx.session = active.session;
    const first = cancelSnapshot(ctx);
    await probeSession(ctx, active.session);
    await rebootDevice(ctx, "system");
    assert.equal(active.counts.checked, 0);
    assert.equal(active.counts.rebooted.length, 0);
    cancelWait.resolve();
    await first;
    assert.equal(active.counts.checked, 1);
  });

  it("logs reboot failure and releases session when sendSessionReboot rejects", async () => {
    const failing = makeFakeSession({
      reboot: async () => {
        throw new Error("reboot write failed");
      },
    });
    const { ctx, state } = createHarness();
    ctx.session = failing.session;

    await rebootDevice(ctx, "bootloader");
    assert.equal(ctx.session, null);
    assert.equal(failing.counts.closed, 1);
    assert.equal(ctx.rebootAbort, null);
    assert.equal(state.idleCalls, 1);
    assert.ok(state.logs.includes("error:reboot write failed"));
  });

  it("keeps session open when reboot throws FastbootCommandError", async () => {
    const failing = makeFakeSession({
      reboot: async () => {
        throw new FastbootCommandError("Reboot rejected");
      },
    });
    const { ctx, state } = createHarness();
    ctx.session = failing.session;
    state.liveDevice = failing.session.info;

    await rebootDevice(ctx, "bootloader");
    assert.equal(ctx.session, failing.session);
    assert.equal(state.liveDevice, failing.session.info);
    assert.equal(failing.counts.closed, 0);
    assert.equal(ctx.rebootAbort, null);
    assert.equal(state.idleCalls, 1);
    assert.ok(state.logs.includes("error:Reboot rejected"));
  });
});
