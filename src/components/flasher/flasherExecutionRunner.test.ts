// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { FastbootWebUsbClient } from "@/lib/flasher/fastbootTransport";
import type {
  FlashPlan, FlashStep, LiveDeviceInfo, UsbConnectionMode,
} from "@/lib/flasher/types";
import type { ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import type {
  FlasherExecutionCatalog, FlasherExecutionDeps,
} from "./flasherExecutionActions";
import {
  applyRunnerSession, buildRunnerCallbacks, canStartPlan, getConfirmPlanKey,
  refreshDeviceSession, runFlashPlanTask, setConfirmPlanKey, startFlashPlan,
  type ExecutionRunnerContext, type ExecutionViewState,
} from "./flasherExecutionRunner";
import { cleanupExecutionContext } from "./flasherUsbListeners";

const TEST_VENDOR_ID = 0x18d1;
const TEST_PRODUCT_ID = 0x4ee0;
const TEST_TIMESTAMP = 1700000000000;
const TEST_SIZE_A = 1024;
const TEST_SIZE_B = 2048;
const TEST_MD5_LENGTH = 32;
const TEST_PROPS = { "ro.product.device": "cheetah" };

const BASE_VIEW: ExecutionViewState = {
  liveDevice: null,
  isConnecting: false,
  awaitingAdbAuth: false,
  connectError: null,
  isRunning: false,
  stepStatuses: {},
  stepErrors: {},
  waitingPrompt: null,
  progress: null,
  deltaFallbackOffer: null,
  confirmOpen: false,
};

const noop = () => undefined;
const noopAsync = async () => undefined;

const BASE_CATALOG: FlasherExecutionCatalog = {
  autoSelectUsbDevice: noop,
  mode: "ota-update",
  flavor: "GMS",
  activeBundle: null,
  activeCdnFile: null,
  effectiveRelease: null,
  isBundleBlocked: false,
  setFlavor: noop,
  setFailedDeltaIds: noop,
  setPreferDelta: noop,
  setSelectedCdnFile: noop,
  setMode: noop,
  setLocalPackages: noop,
};

interface FakeSessionHandle {
  session: ConnectedUsbSession;
  getCloseCount: () => number;
}

interface SessionOptions {
  mode?: UsbConnectionMode;
  probeDevice?: (signal?: AbortSignal) => Promise<LiveDeviceInfo>;
}

function createFakeDevice(): USBDevice {
  return {
    vendorId: TEST_VENDOR_ID,
    productId: TEST_PRODUCT_ID,
    deviceClass: 0,
    deviceSubclass: 0,
    deviceProtocol: 0,
    manufacturerName: "Test",
    productName: "Device",
    serialNumber: "SER1",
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
    transferIn: async () => ({ status: "ok" as const, data: new DataView(new ArrayBuffer(0)) }),
    transferOut: async () => ({ status: "ok" as const, bytesWritten: 0 }),
    forget: noopAsync,
  };
}

function createFakeSession(options: SessionOptions = {}): FakeSessionHandle {
  const usbDevice = createFakeDevice();
  const mode = options.mode ?? "fastboot";
  const info = buildLiveDeviceInfoFromProps(mode, "SER1", TEST_PROPS);
  const fastboot = new FastbootWebUsbClient(usbDevice);
  fastboot.probeDevice = options.probeDevice ?? (async () => info);
  let closeCount = 0;
  const session: ConnectedUsbSession = {
    kind: "fastboot",
    usbDevice,
    info,
    fastboot,
    get isClosed() {
      return closeCount > 0;
    },
    async close() {
      closeCount += 1;
    },
  };
  return { session, getCloseCount: () => closeCount };
}

function makeStep(overrides: Partial<FlashStep> = {}): FlashStep {
  return {
    id: "step-1",
    type: "adb-sideload",
    title: "Sideload",
    detail: "Apply update package",
    ...overrides,
  };
}

function makePlan(
  planOverrides: Partial<FlashPlan> = {},
  stepOverrides?: Partial<FlashStep>,
): FlashPlan {
  const defaultStep = makeStep(stepOverrides);
  const steps = stepOverrides ? [defaultStep] : (planOverrides.steps ?? [defaultStep]);
  return {
    deviceCodename: "cheetah",
    mode: "ota-update",
    topology: "ab-vab",
    issues: [],
    cliCommands: [],
    requiresDestructiveConfirm: false,
    destructiveSummary: null,
    ...planOverrides,
    steps,
  };
}

interface RunnerHarness {
  ctx: ExecutionRunnerContext;
  logs: string[];
  getView: () => ExecutionViewState;
}

function createHarness(
  depOverrides: Partial<FlasherExecutionDeps> = {},
  catalogOverrides: Partial<FlasherExecutionCatalog> = {},
): RunnerHarness {
  let view: ExecutionViewState = { ...BASE_VIEW };
  let running = false;
  const logs: string[] = [];
  const unmountAbort = new AbortController();
  const deps: FlasherExecutionDeps = {
    executePlan: async () => ({ succeeded: true }),
    isWebUsbSupported: () => true,
    getWebUsbUnsupportedReason: () => null,
    rebootReconnectDelayMs: 0,
    requestUsbSession: async () => createFakeSession().session,
    connectAuthorizedUsbSession: async () => null,
    reconnectUsbSession: async () => null,
    forgetUsbDevice: noopAsync,
    ...depOverrides,
  };
  const patchView = (next: ExecutionViewState | Partial<ExecutionViewState> |
    ((prev: ExecutionViewState) => ExecutionViewState)) => {
    view = typeof next === "function" ? next(view) : { ...view, ...next };
  };
  const ctx: ExecutionRunnerContext = {
    connecting: false,
    session: null,
    activeCommandAbort: null,
    rebootAbort: null,
    connectAbort: null,
    confirmPlanKey: null,
    abort: null,
    deltaOffer: null,
    checkpoint: null,
    unmountAbort,
    unmountSignal: unmountAbort.signal,
    catalog: { ...BASE_CATALOG, ...catalogOverrides },
    deps,
    alive: () => !unmountAbort.signal.aborted,
    isRunning: () => running,
    isWaitingCheckpoint: () => ctx.checkpoint !== null,
    setRunning: (value: boolean) => {
      running = value;
    },
    log: (level, message) => {
      logs.push(`${level}:${message}`);
    },
    patch: (next) => {
      patchView(next);
    },
    patchView,
  };
  return { ctx, logs, getView: () => view };
}

function makeFallback(prefix: string, artifactSize: number) {
  return {
    artifactUrl: `https://example.com/${prefix}.zip`,
    artifactFilename: `${prefix}.zip`,
    artifactSize,
    artifactMd5: prefix.repeat(TEST_MD5_LENGTH),
  };
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("flasherExecutionRunner", () => {
  it("distinguishes distinct File instances and plan metadata in getConfirmPlanKey", () => {
    const fileA = new File(["abcd"], "ota.zip", { lastModified: TEST_TIMESTAMP });
    const fileB = new File(["efgh"], "ota.zip", { lastModified: TEST_TIMESTAMP });
    assert.equal(fileA.name, fileB.name);
    assert.equal(fileA.size, fileB.size);
    assert.equal(fileA.lastModified, fileB.lastModified);

    const base = makePlan(
      { destructiveSummary: "Wipes data" },
      {
        localFile: fileA,
        rebootTarget: "recovery",
        requiredUsbMode: ["adb-sideload"],
        fallbackStep: makeFallback("a", TEST_SIZE_A),
      },
    );
    const baseKey = getConfirmPlanKey(base);
    assert.equal(getConfirmPlanKey(base), baseKey);

    const stepWith = (overrides: Partial<FlashStep>) =>
      getConfirmPlanKey(makePlan(base, { ...base.steps[0], ...overrides }));
    const changedKeys = [
      stepWith({ localFile: fileB }),
      stepWith({ rebootTarget: "bootloader" }),
      stepWith({ requiredUsbMode: ["fastboot"] }),
      stepWith({ fallbackStep: makeFallback("b", TEST_SIZE_B) }),
      getConfirmPlanKey(makePlan({ ...base, topology: "ab-legacy" })),
      getConfirmPlanKey(makePlan({ ...base, destructiveSummary: "No wipe" })),
    ];
    for (const key of changedKeys) {
      assert.notEqual(key, baseKey);
    }
  });

  it("blocks plan start on missing WebUSB, active USB command, or blocked plan", () => {
    const plan = makePlan();
    const cmdHarness = createHarness();
    cmdHarness.ctx.activeCommandAbort = new AbortController();
    const connHarness = createHarness();
    connHarness.ctx.connecting = true;
    const rebootHarness = createHarness();
    rebootHarness.ctx.rebootAbort = new AbortController();
    const runningHarness = createHarness();
    runningHarness.ctx.setRunning(true);
    const noUsbHarness = createHarness({ isWebUsbSupported: () => false });
    const bundleBlockedHarness = createHarness({}, { isBundleBlocked: true });
    const readyHarness = createHarness();

    const blockedHarnesses = [
      noUsbHarness, bundleBlockedHarness, cmdHarness, connHarness, rebootHarness, runningHarness,
    ];
    for (const h of blockedHarnesses) {
      assert.equal(canStartPlan(h.ctx, plan), false);
    }

    const blockerPlan = makePlan({
      issues: [{ id: "b1", severity: "blocker", title: "Locked", detail: "Unlock first" }],
    });
    assert.equal(canStartPlan(readyHarness.ctx, null), false);
    assert.equal(canStartPlan(readyHarness.ctx, makePlan({ steps: [] })), false);
    assert.equal(canStartPlan(readyHarness.ctx, blockerPlan), false);
    assert.equal(canStartPlan(readyHarness.ctx, plan), true);
  });

  it("adopts active sessions, clears aborted runs on null, and closes late sessions", () => {
    const h = createHarness();
    const ctrl = new AbortController();
    h.ctx.abort = ctrl;
    const active = createFakeSession();
    const lateAbort = createFakeSession();
    const lateCleanup = createFakeSession();

    h.ctx.patchView({ connectError: "prior error" });
    applyRunnerSession(h.ctx, ctrl, null);
    assert.equal(h.getView().connectError, "prior error");

    applyRunnerSession(h.ctx, ctrl, active.session);
    assert.equal(h.ctx.session, active.session);
    assert.equal(h.getView().liveDevice?.mode, "fastboot");
    assert.equal(h.getView().connectError, null);

    ctrl.abort();
    applyRunnerSession(h.ctx, ctrl, lateAbort.session);
    assert.equal(lateAbort.getCloseCount(), 1);
    assert.equal(h.ctx.session, active.session);

    applyRunnerSession(h.ctx, ctrl, null);
    assert.equal(h.ctx.session, null);
    assert.equal(h.getView().liveDevice, null);
    assert.equal(h.getView().awaitingAdbAuth, false);
    assert.equal(h.getView().connectError, null);

    cleanupExecutionContext(h.ctx);
    applyRunnerSession(h.ctx, ctrl, lateCleanup.session);
    assert.equal(lateCleanup.getCloseCount(), 1);
  });

  it("rejects stale onWaitingUser without disturbing an active checkpoint", async () => {
    const h = createHarness();
    const activeCtrl = new AbortController();
    const staleCtrl = new AbortController();
    const step = makeStep();
    h.ctx.abort = activeCtrl;

    const activeCallbacks = buildRunnerCallbacks(h.ctx, activeCtrl);
    const staleCallbacks = buildRunnerCallbacks(h.ctx, staleCtrl);

    const activeWait = activeCallbacks.onWaitingUser(step, "Confirm on phone");
    assert.equal(h.getView().waitingPrompt?.prompt, "Confirm on phone");

    await assert.rejects(
      () => staleCallbacks.onWaitingUser(step, "Stale prompt"),
      { name: "AbortError" },
    );
    assert.equal(h.getView().waitingPrompt?.prompt, "Confirm on phone");

    h.ctx.checkpoint?.();
    await activeWait;
    assert.equal(h.getView().waitingPrompt, null);

    const abortedWait = activeCallbacks.onWaitingUser(step, "Waiting again");
    activeCtrl.abort();
    await assert.rejects(() => abortedWait, { name: "AbortError" });
    assert.equal(h.getView().waitingPrompt, null);
  });

  it("forwards runner callbacks and avoids duplicate error logs", async () => {
    const step = makeStep();
    const progress = {
      phase: "Uploading", transferredBytes: 50, totalBytes: 100, percent: 50, bytesPerSecond: 1024,
    };
    const device = buildLiveDeviceInfoFromProps("fastbootd", "SER1", TEST_PROPS);
    const hSuccess = createHarness({
      executePlan: async (_plan, _getSession, _setSession, cb) => {
        cb.onStepStatus(step.id, "running");
        cb.onStepStatus(step.id, "failed", "Checksum mismatch");
        cb.onProgress(progress);
        cb.onDeviceChanged(device);
        cb.onDeltaFallbackSuggested(step, "Delta hash mismatch");
        return { succeeded: true };
      },
    });
    await runFlashPlanTask(hSuccess.ctx, makePlan({}, step));
    assert.equal(hSuccess.getView().stepStatuses[step.id], "failed");
    assert.equal(hSuccess.getView().stepErrors[step.id], "Checksum mismatch");
    assert.equal(hSuccess.getView().liveDevice?.mode, "fastbootd");
    assert.equal(hSuccess.getView().deltaFallbackOffer?.reason, "Delta hash mismatch");
    assert.equal(hSuccess.getView().progress, null);
    assert.equal(hSuccess.getView().isRunning, false);
    assert.ok(hSuccess.logs.includes("warn:Delta fallback suggested: Delta hash mismatch"));
    assert.ok(hSuccess.logs.includes("success:Flash plan completed successfully."));

    const hDedup = createHarness({
      executePlan: async (_plan, _getSession, _setSession, cb) => {
        cb.onLog("error", "Sideload failed");
        return { succeeded: false, errorMessage: "Sideload failed" };
      },
    });
    await runFlashPlanTask(hDedup.ctx, makePlan());
    assert.deepEqual(
      hDedup.logs.filter((entry) => entry.startsWith("error:")),
      ["error:Sideload failed"],
    );

    const hFallback = createHarness({
      executePlan: async () => ({ succeeded: false, errorMessage: "Fallback failure" }),
    });
    await runFlashPlanTask(hFallback.ctx, makePlan());
    assert.deepEqual(
      hFallback.logs.filter((entry) => entry.startsWith("error:")),
      ["error:Fallback failure"],
    );

    const hThrown = createHarness({
      executePlan: async () => {
        throw new Error("Transport dropped");
      },
    });
    await runFlashPlanTask(hThrown.ctx, makePlan());
    assert.deepEqual(
      hThrown.logs.filter((entry) => entry.startsWith("error:")),
      ["error:Transport dropped"],
    );

    const hAborted = createHarness({
      executePlan: async () => {
        throw new DOMException("Aborted", "AbortError");
      },
    });
    await runFlashPlanTask(hAborted.ctx, makePlan());
    assert.deepEqual(
      hAborted.logs.filter((entry) => entry.startsWith("error:")),
      [],
    );
  });

  it("refreshes active session, logs probe errors, and stays silent on unmount abort", async () => {
    const updated = buildLiveDeviceInfoFromProps("fastbootd", "SER1", TEST_PROPS);
    const h = createHarness();
    let checkCalls = 0;

    await refreshDeviceSession(h.ctx);
    assert.equal(checkCalls, 0);

    h.ctx.session = createFakeSession({
      probeDevice: async () => {
        checkCalls += 1;
        return updated;
      },
    }).session;
    h.ctx.connecting = true;
    await refreshDeviceSession(h.ctx);
    assert.equal(checkCalls, 0);

    h.ctx.connecting = false;
    await refreshDeviceSession(h.ctx);
    assert.equal(h.getView().liveDevice?.mode, "fastbootd");
    assert.ok(h.logs.some((entry) => entry.includes("Refreshed device properties")));

    h.ctx.session = createFakeSession({
      probeDevice: async () => {
        throw new Error("Probe transfer failed");
      },
    }).session;
    await refreshDeviceSession(h.ctx);
    assert.ok(h.logs.includes("error:Probe transfer failed"));

    const errorCountBeforeAbort = h.logs.filter((entry) => entry.startsWith("error:")).length;
    h.ctx.session = createFakeSession({
      probeDevice: async () => {
        h.ctx.unmountAbort.abort();
        throw new DOMException("Cancelled", "AbortError");
      },
    }).session;
    await refreshDeviceSession(h.ctx);
    assert.equal(
      h.logs.filter((entry) => entry.startsWith("error:")).length,
      errorCountBeforeAbort,
    );
  });

  it("opens destructive confirmation and rejects stale confirmation on plan change", async () => {
    const ran: FlashPlan[] = [];
    const h = createHarness({
      executePlan: async (plan) => {
        ran.push(plan);
        return { succeeded: true };
      },
    });
    const clean = makePlan({ mode: "clean", requiresDestructiveConfirm: true });

    startFlashPlan(h.ctx, clean, false);
    assert.equal(h.getView().confirmOpen, true);
    assert.equal(ran.length, 0);

    startFlashPlan(h.ctx, makePlan({ ...clean, deviceCodename: "lynx" }), true);
    assert.equal(h.getView().confirmOpen, false);
    assert.equal(ran.length, 0);

    setConfirmPlanKey(h.ctx, null);
    startFlashPlan(h.ctx, clean, false);
    startFlashPlan(h.ctx, clean, true);
    await flushMicrotasks();
    assert.equal(ran.length, 1);
    assert.equal(h.getView().confirmOpen, false);
    assert.equal(h.getView().isRunning, false);

    const nonDestructive = makePlan({ mode: "ota-update", requiresDestructiveConfirm: false });
    startFlashPlan(h.ctx, nonDestructive, false);
    await flushMicrotasks();
    assert.equal(ran.length, 2);
  });
});
