// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "./adbProps";
import type { AdbProgressCallback } from "./adbTransport";
import {
  runAdbSideloadStep,
  runCheckDeviceStep,
  runRebootDeviceStep,
  runVerifyArtifactStep,
  type DeviceStepContext,
} from "./runnerDeviceSteps";
import type {
  FlashStep,
  LiveDeviceInfo,
  LogEntry,
  RebootTarget,
  TransferProgress,
  UsbConnectionMode,
} from "./types";
import { createAbortError } from "./usbDevice";
import {
  AdbWebUsbClient,
  FastbootWebUsbClient,
  type ConnectedUsbSession,
} from "./webusbTransport";

const HELLO_MD5 = "5d41402abc4b2a76b9719d911017c592";
const WRONG_MD5 = "00000000000000000000000000000000";
const SHA256_SAMPLE = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const ABORT_ERR = { name: "AbortError" };
const PROGRESS: TransferProgress = {
  phase: "Sideloading",
  transferredBytes: 512,
  totalBytes: 1024,
  percent: 50,
  bytesPerSecond: 1024,
};
const FALLBACK_STEP = {
  artifactUrl: "https://example.com/full.zip",
  artifactFilename: "full.zip",
  artifactSize: 100,
  artifactMd5: HELLO_MD5,
};
const noopAsync = async () => undefined;

const createUsb = (opened = true): USBDevice => ({
  vendorId: 0x18d1,
  productId: 0x4ee0,
  deviceClass: 0,
  deviceSubclass: 0,
  deviceProtocol: 0,
  manufacturerName: "Test",
  productName: "Device",
  serialNumber: "SN-01",
  configuration: null,
  configurations: [],
  opened,
  open: noopAsync,
  close: noopAsync,
  selectConfiguration: noopAsync,
  claimInterface: noopAsync,
  releaseInterface: noopAsync,
  selectAlternateInterface: noopAsync,
  clearHalt: noopAsync,
  reset: noopAsync,
  transferIn: async () => ({ status: "ok", data: new DataView(new ArrayBuffer(0)) }),
  transferOut: async () => ({ bytesWritten: 0, status: "ok" }),
});

const makeInfo = (mode: UsbConnectionMode, codename = "cheetah"): LiveDeviceInfo =>
  buildLiveDeviceInfoFromProps(mode, "SN-01", { "ro.product.device": codename });

const makeStep = (type: FlashStep["type"], extra: Partial<FlashStep> = {}): FlashStep => ({
  id: type,
  type,
  title: type,
  detail: type,
  ...extra,
});

type FastbootTarget = "bootloader" | "fastboot" | "recovery" | "system";
type FastbootHooks = {
  onProbe?: (signal?: AbortSignal) => Promise<LiveDeviceInfo>;
  onReboot?: (target: string, signal?: AbortSignal) => Promise<void>;
};
type AdbHooks = {
  onProbe?: (signal?: AbortSignal) => Promise<LiveDeviceInfo>;
  onReboot?: (target: RebootTarget) => Promise<void>;
  onSideload?: (
    blob: Blob,
    onProgress?: AdbProgressCallback,
    signal?: AbortSignal,
  ) => Promise<void>;
};

class FakeFastboot extends FastbootWebUsbClient {
  readonly reboots: string[] = [];
  constructor(usb: USBDevice, private readonly hooks: FastbootHooks = {}) {
    super(usb);
  }
  override async probeDevice(signal?: AbortSignal): Promise<LiveDeviceInfo> {
    return this.hooks.onProbe ? this.hooks.onProbe(signal) : makeInfo("fastboot", "probed-fb");
  }
  override async reboot(target: FastbootTarget = "system", signal?: AbortSignal) {
    this.reboots.push(target);
    await this.hooks.onReboot?.(target, signal);
  }
}

class FakeAdb extends AdbWebUsbClient {
  readonly reboots: RebootTarget[] = [];
  constructor(usb: USBDevice, private readonly hooks: AdbHooks = {}) {
    super(usb);
  }
  override async probeDevice(signal?: AbortSignal): Promise<LiveDeviceInfo> {
    return this.hooks.onProbe ? this.hooks.onProbe(signal) : makeInfo("adb-device", "probed-adb");
  }
  override async reboot(target: RebootTarget = "system"): Promise<void> {
    this.reboots.push(target);
    await this.hooks.onReboot?.(target);
  }
  override async sideload(blob: Blob, onProgress?: AdbProgressCallback, signal?: AbortSignal) {
    await this.hooks.onSideload?.(blob, onProgress, signal);
  }
}

type LogRecord = {
  level: LogEntry["level"];
  message: string;
};
type FallbackRecord = {
  stepId: string;
  reason: string;
};
type SessionClients = {
  fastboot?: FastbootWebUsbClient;
  adb?: AdbWebUsbClient;
  usb?: USBDevice;
};
type HarnessOptions = {
  session?: ConnectedUsbSession | null;
  signal?: AbortSignal;
  blob?: Blob;
  cachedMd5?: Map<Blob, string>;
  onWaitingUser?: DeviceStepContext["onWaitingUser"];
};

function createHarness(options: HarnessOptions = {}) {
  let current = options.session ?? null;
  let lastRebootAt: number | null = null;
  const logs: LogRecord[] = [];
  const deviceChanges: Array<LiveDeviceInfo | null> = [];
  const progressEvents: Array<TransferProgress | null> = [];
  const fallbacks: FallbackRecord[] = [];
  const md5Cache = options.cachedMd5 ?? new Map<Blob, string>();
  const ctx: DeviceStepContext = {
    getSession: () => current,
    setSession: (next) => {
      current = next;
    },
    onStepStatus: () => undefined,
    onLog: (level, message) => {
      logs.push({ level, message });
    },
    onDeviceChanged: (info) => {
      deviceChanges.push(info);
    },
    onWaitingUser: options.onWaitingUser ?? (() => Promise.reject(new Error("Unexpected wait"))),
    onProgress: (progress) => {
      progressEvents.push(progress);
    },
    resolveStepBlob: async () => options.blob ?? new Blob(["hello"]),
    getVerifiedMd5: (blob) => md5Cache.get(blob),
    setVerifiedMd5: (blob, md5) => {
      md5Cache.set(blob, md5);
    },
    setLastRebootAt: (timestamp) => {
      lastRebootAt = timestamp;
    },
    onDeltaFallbackSuggested: (step, reason) => {
      fallbacks.push({ stepId: step.id, reason });
    },
    signal: options.signal ?? new AbortController().signal,
    get lastRebootAt() {
      return lastRebootAt;
    },
  };
  return { ctx, logs, deviceChanges, progressEvents, fallbacks, md5Cache };
}

function stallAndAbort<T>(controller: AbortController): Promise<T> {
  queueMicrotask(() => {
    controller.abort();
  });
  return new Promise<T>(() => undefined);
}

function makeSession(mode: UsbConnectionMode, clients: SessionClients) {
  let closeCalls = 0;
  let closed = false;
  const session: ConnectedUsbSession = {
    kind: mode === "fastboot" || mode === "fastbootd" ? "fastboot" : "adb",
    usbDevice: clients.usb ?? createUsb(true),
    ...(clients.fastboot ? { fastboot: clients.fastboot } : {}),
    ...(clients.adb ? { adb: clients.adb } : {}),
    info: makeInfo(mode, "initial"),
    get isClosed() {
      return closed;
    },
    close: async () => {
      closed = true;
      closeCalls += 1;
    },
  };
  return { session, getCloseCalls: () => closeCalls };
}

function makeTransientAdbSession(mode: "adb-device" | "adb-sideload"): ConnectedUsbSession {
  const usb = createUsb();
  const adbClient = new FakeAdb(usb);
  let reads = 0;
  return {
    kind: "adb",
    usbDevice: usb,
    info: makeInfo(mode),
    get adb() {
      reads += 1;
      return reads === 1 ? adbClient : undefined;
    },
    close: noopAsync,
  };
}

function setupFastboot(
  mode: "fastboot" | "fastbootd",
  hooks: FastbootHooks = {},
  signal?: AbortSignal,
) {
  const usb = createUsb();
  const fastboot = new FakeFastboot(usb, hooks);
  const { session, getCloseCalls } = makeSession(mode, { fastboot, usb });
  return { fastboot, session, getCloseCalls, harness: createHarness({ session, signal }) };
}

function setupAdb(
  mode: "adb-device" | "adb-sideload",
  hooks: AdbHooks = {},
  signal?: AbortSignal,
) {
  const usb = createUsb();
  const adb = new FakeAdb(usb, hooks);
  const { session, getCloseCalls } = makeSession(mode, { adb, usb });
  return { adb, session, getCloseCalls, harness: createHarness({ session, signal }) };
}

describe("runCheckDeviceStep", () => {
  it("probes fastboot, fails closed without session, and rejects mode mismatch", async () => {
    const readyCase = setupFastboot("fastboot");
    const fbStep = makeStep("check-device", { requiredUsbMode: ["fastboot"] });
    await runCheckDeviceStep(readyCase.harness.ctx, fbStep);
    assert.equal(readyCase.session.info.codename, "probed-fb");
    assert.equal(readyCase.harness.deviceChanges[0]?.codename, "probed-fb");

    const missingHarness = createHarness({
      onWaitingUser: () => Promise.reject(new Error("Waiting for USB device")),
    });
    await assert.rejects(
      runCheckDeviceStep(missingHarness.ctx, makeStep("check-device")),
      /Waiting/,
    );

    const mismatch = setupFastboot("fastbootd", {
      onProbe: async () => makeInfo("fastboot", "bootloader-only"),
    });
    const mismatchStep = makeStep("check-device", { requiredUsbMode: ["fastbootd"] });
    await assert.rejects(
      runCheckDeviceStep(mismatch.harness.ctx, mismatchStep),
      /expected fastbootd/,
    );
    assert.equal(mismatch.session.info.mode, "fastboot");
    assert.equal(mismatch.harness.deviceChanges[0]?.mode, "fastboot");
  });

  it("handles mid-probe session swap on success and failure", async () => {
    let clear: () => void = () => undefined;
    const disconnectedCase = setupFastboot("fastboot", {
      onProbe: async () => {
        clear();
        return makeInfo("fastboot", "stale-device");
      },
    });
    clear = () => disconnectedCase.harness.ctx.setSession(null);
    const step = makeStep("check-device");
    await assert.rejects(runCheckDeviceStep(disconnectedCase.harness.ctx, step), /disconnected/);
    assert.equal(disconnectedCase.session.info.codename, "initial");
    assert.equal(disconnectedCase.harness.deviceChanges.length, 0);

    const replacement = makeSession("fastboot", { fastboot: new FakeFastboot(createUsb()) });
    let swap: () => void = () => undefined;
    const swappedCase = setupFastboot("fastboot", {
      onProbe: async () => {
        swap();
        throw new Error("Probe timeout");
      },
    });
    swap = () => swappedCase.harness.ctx.setSession(replacement.session);
    await assert.rejects(runCheckDeviceStep(swappedCase.harness.ctx, step), /Probe timeout/);
    assert.equal(swappedCase.getCloseCalls(), 1);
    assert.equal(replacement.getCloseCalls(), 0);
    assert.equal(swappedCase.harness.ctx.getSession(), replacement.session);

    let closeCurrent: () => Promise<void> = async () => undefined;
    const closedCase = setupAdb("adb-device", {
      onProbe: async () => {
        await closeCurrent();
        return makeInfo("adb-device", "stale-closed");
      },
    });
    closeCurrent = () => closedCase.session.close();
    await assert.rejects(runCheckDeviceStep(closedCase.harness.ctx, step), /disconnected/);
    assert.equal(closedCase.harness.ctx.getSession(), null);
    assert.deepEqual(closedCase.harness.deviceChanges, [null]);
    assert.equal(closedCase.getCloseCalls(), 2);
    assert.equal(closedCase.session.info.codename, "initial");
  });

  it("aborts stalled fastboot and ADB probes and closes sessions", async () => {
    const fastbootController = new AbortController();
    const fastbootCase = setupFastboot("fastboot", {
      onProbe: () => stallAndAbort(fastbootController),
    }, fastbootController.signal);
    await assert.rejects(
      runCheckDeviceStep(fastbootCase.harness.ctx, makeStep("check-device")), ABORT_ERR,
    );
    assert.equal(fastbootCase.getCloseCalls(), 1);
    assert.equal(fastbootCase.harness.ctx.getSession(), null);

    const adbController = new AbortController();
    let adbSignal: AbortSignal | undefined;
    const adbCase = setupAdb("adb-device", {
      onProbe: (signal) => {
        adbSignal = signal;
        return stallAndAbort(adbController);
      },
    }, adbController.signal);
    await assert.rejects(
      runCheckDeviceStep(adbCase.harness.ctx, makeStep("check-device")), ABORT_ERR,
    );
    assert.equal(adbSignal, adbController.signal);
    assert.equal(adbCase.getCloseCalls(), 1);
    assert.equal(adbCase.harness.ctx.getSession(), null);
  });

  it("closes poisoned session on non-abort fastboot and ADB probe errors", async () => {
    const fastbootCase = setupFastboot("fastboot", {
      onProbe: () => Promise.reject(new Error("USB stall")),
    });
    await assert.rejects(
      runCheckDeviceStep(fastbootCase.harness.ctx, makeStep("check-device")),
      /USB stall/,
    );
    assert.equal(fastbootCase.getCloseCalls(), 1);
    assert.equal(fastbootCase.harness.ctx.getSession(), null);

    const adbCase = setupAdb("adb-device", {
      onProbe: () => Promise.reject(new Error("ADB desync")),
    });
    await assert.rejects(
      runCheckDeviceStep(adbCase.harness.ctx, makeStep("check-device")),
      /ADB desync/,
    );
    assert.equal(adbCase.getCloseCalls(), 1);
    assert.equal(adbCase.harness.ctx.getSession(), null);
  });
});

describe("runVerifyArtifactStep", () => {
  it("throws on empty blob and reuses cached MD5 without re-hashing", async () => {
    const emptyHarness = createHarness({ blob: new Blob([]) });
    await assert.rejects(
      runVerifyArtifactStep(emptyHarness.ctx, makeStep("verify-artifact")),
      /empty/,
    );

    const blob = new Blob(["hello"]);
    let sliceCalled = false;
    blob.slice = () => {
      sliceCalled = true;
      return new Blob([]);
    };
    const harness = createHarness({ blob, cachedMd5: new Map([[blob, HELLO_MD5]]) });
    const step = makeStep("verify-artifact", {
      artifactFilename: "ota.zip",
      artifactMd5: HELLO_MD5,
    });
    await runVerifyArtifactStep(harness.ctx, step);
    assert.equal(sliceCalled, false);
    assert.ok(harness.logs.some((entry) => entry.message.includes("5d41402a")));
  });

  it("streams uncached file through StreamingMd5 and rejects mismatch", async () => {
    const localFile = new File(["hello"], "ota.zip");
    const harness = createHarness({ blob: localFile });
    const validStep = makeStep("verify-artifact", {
      localFile,
      artifactMd5: HELLO_MD5.toUpperCase(),
    });
    await runVerifyArtifactStep(harness.ctx, validStep);
    assert.equal(harness.md5Cache.get(localFile), HELLO_MD5);

    const badBlob = new Blob(["hello"]);
    const badHarness = createHarness({ blob: badBlob });
    const badStep = makeStep("verify-artifact", { artifactMd5: WRONG_MD5 });
    await assert.rejects(runVerifyArtifactStep(badHarness.ctx, badStep), /MD5 mismatch/);
    assert.equal(badHarness.md5Cache.has(badBlob), false);
  });

  it("skips MD5 check for SHA-256 strings and aborts mid-hash", async () => {
    const shaHarness = createHarness({ blob: new Blob(["hello"]) });
    const shaStep = makeStep("verify-artifact", { artifactMd5: SHA256_SAMPLE });
    await runVerifyArtifactStep(shaHarness.ctx, shaStep);
    assert.ok(shaHarness.logs.some((entry) => entry.message.includes("5 bytes")));

    const controller = new AbortController();
    const blob = new Blob(["hello"]);
    const originalSlice = blob.slice.bind(blob);
    blob.slice = (start?: number, end?: number) => {
      controller.abort();
      return originalSlice(start, end);
    };
    const abortHarness = createHarness({ blob, signal: controller.signal });
    const md5Step = makeStep("verify-artifact", { artifactMd5: HELLO_MD5 });
    await assert.rejects(runVerifyArtifactStep(abortHarness.ctx, md5Step), ABORT_ERR);
  });
});

describe("runRebootDeviceStep", () => {
  it("reboots ADB to sideload and maps fastboot sideload to recovery", async () => {
    const adbCase = setupAdb("adb-device");
    const step = makeStep("reboot-device", { rebootTarget: "sideload" });
    await runRebootDeviceStep(adbCase.harness.ctx, step);
    assert.deepEqual(adbCase.adb.reboots, ["sideload"]);
    assert.equal(adbCase.getCloseCalls(), 1);
    assert.equal(adbCase.harness.ctx.getSession(), null);
    assert.ok(adbCase.harness.ctx.lastRebootAt !== null);

    const fastbootCase = setupFastboot("fastboot");
    await runRebootDeviceStep(fastbootCase.harness.ctx, step);
    assert.deepEqual(fastbootCase.fastboot.reboots, ["recovery"]);
    assert.equal(fastbootCase.getCloseCalls(), 1);
    assert.ok(fastbootCase.harness.logs.some((entry) => entry.level === "warn"));
  });

  it("aborts stalled fastboot and ADB reboots and closes sessions", async () => {
    const fastbootController = new AbortController();
    const fastbootCase = setupFastboot(
      "fastboot",
      { onReboot: () => stallAndAbort(fastbootController) },
      fastbootController.signal,
    );
    const fbStep = makeStep("reboot-device", { rebootTarget: "bootloader" });
    await assert.rejects(runRebootDeviceStep(fastbootCase.harness.ctx, fbStep), ABORT_ERR);
    assert.equal(fastbootCase.getCloseCalls(), 1);
    assert.equal(fastbootCase.harness.ctx.getSession(), null);

    const adbController = new AbortController();
    const adbCase = setupAdb(
      "adb-device",
      { onReboot: () => stallAndAbort(adbController) },
      adbController.signal,
    );
    const adbStep = makeStep("reboot-device", { rebootTarget: "recovery" });
    await assert.rejects(runRebootDeviceStep(adbCase.harness.ctx, adbStep), ABORT_ERR);
    assert.equal(adbCase.getCloseCalls(), 1);
  });

  it("omits lastRebootAt without transport and skips reboot on checkpoint abort", async () => {
    const missingHarness = createHarness({ session: makeTransientAdbSession("adb-device") });
    await assert.rejects(
      runRebootDeviceStep(missingHarness.ctx, makeStep("reboot-device")),
      /transport/,
    );
    assert.equal(missingHarness.ctx.lastRebootAt, null);

    const controller = new AbortController();
    const adbCase = setupAdb("adb-device");
    let attach: () => void = () => undefined;
    const checkpointHarness = createHarness({
      signal: controller.signal,
      onWaitingUser: async () => {
        attach();
        controller.abort();
      },
    });
    attach = () => {
      checkpointHarness.ctx.setSession(adbCase.session);
    };
    await assert.rejects(
      runRebootDeviceStep(checkpointHarness.ctx, makeStep("reboot-device")),
      ABORT_ERR,
    );
    assert.deepEqual(adbCase.adb.reboots, []);
  });

  it("rejects when aborted during reboot cleanup and closes swapped original session", async () => {
    const controller = new AbortController();
    const fastbootCase = setupFastboot(
      "fastboot",
      {
        onReboot: async () => {
          controller.abort();
        },
      },
      controller.signal,
    );
    await assert.rejects(
      runRebootDeviceStep(fastbootCase.harness.ctx, makeStep("reboot-device")),
      ABORT_ERR,
    );
    assert.equal(fastbootCase.getCloseCalls(), 1);
    assert.ok(fastbootCase.harness.ctx.lastRebootAt !== null);

    const replacement = makeSession("adb-device", { adb: new FakeAdb(createUsb()) });
    let swap: () => void = () => undefined;
    const originalCase = setupAdb("adb-device", {
      onReboot: async () => {
        swap();
      },
    });
    swap = () => {
      originalCase.harness.ctx.setSession(replacement.session);
    };
    await runRebootDeviceStep(originalCase.harness.ctx, makeStep("reboot-device"));
    assert.equal(originalCase.getCloseCalls(), 1);
    assert.equal(replacement.getCloseCalls(), 0);
    assert.equal(originalCase.harness.ctx.getSession(), replacement.session);
  });
});

describe("runAdbSideloadStep", () => {
  it("streams blob, resets progress, closes session, and rejects missing ADB", async () => {
    const adbCase = setupAdb("adb-sideload", {
      onSideload: async (_blob, onProgress) => {
        onProgress?.(PROGRESS);
      },
    });
    const step = makeStep("adb-sideload", { artifactFilename: "ota.zip" });
    await runAdbSideloadStep(adbCase.harness.ctx, step);
    assert.deepEqual(adbCase.harness.progressEvents, [PROGRESS, null]);
    assert.equal(adbCase.getCloseCalls(), 1);
    assert.equal(adbCase.harness.ctx.getSession(), null);

    const missingHarness = createHarness({ session: makeTransientAdbSession("adb-sideload") });
    await assert.rejects(runAdbSideloadStep(missingHarness.ctx, makeStep("adb-sideload")), /ADB/);
  });

  it("suggests delta fallback on non-abort error but not on AbortError", async () => {
    const step = makeStep("adb-sideload", { fallbackStep: FALLBACK_STEP });
    const failCase = setupAdb("adb-sideload", {
      onSideload: () => Promise.reject(new Error("Precondition failed")),
    });
    await assert.rejects(runAdbSideloadStep(failCase.harness.ctx, step), /Precondition failed/);
    assert.equal(failCase.harness.fallbacks[0]?.reason, "Precondition failed");

    const controller = new AbortController();
    const abortCase = setupAdb(
      "adb-sideload",
      {
        onSideload: async () => {
          controller.abort();
          throw createAbortError();
        },
      },
      controller.signal,
    );
    await assert.rejects(runAdbSideloadStep(abortCase.harness.ctx, step), ABORT_ERR);
    assert.equal(abortCase.harness.fallbacks.length, 0);
  });

  it("aborts stalled adb.sideload, ignores late progress, and skips fallback", async () => {
    const controller = new AbortController();
    let capturedProgress: AdbProgressCallback | undefined;
    const sideloadCase = setupAdb("adb-sideload", {
      onSideload: (_blob, onProgress) => {
        capturedProgress = onProgress;
        return stallAndAbort(controller);
      },
    }, controller.signal);
    const step = makeStep("adb-sideload", { fallbackStep: FALLBACK_STEP });
    await assert.rejects(runAdbSideloadStep(sideloadCase.harness.ctx, step), ABORT_ERR);
    capturedProgress?.(PROGRESS);
    assert.deepEqual(sideloadCase.harness.progressEvents, [null]);
    assert.equal(sideloadCase.getCloseCalls(), 1);
    assert.equal(sideloadCase.harness.ctx.getSession(), null);
    assert.equal(sideloadCase.harness.fallbacks.length, 0);
  });
});
