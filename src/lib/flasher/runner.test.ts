// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "./adbProps";
import { AdbWebUsbClient } from "./adbTransport";
import { FastbootWebUsbClient, type FastbootTransferOptions } from "./fastbootTransport";
import { executeFlashPlan, type RunnerCallbacks } from "./runner";
import type {
  FlashPlan, FlashStep, LiveDeviceInfo, PreFlightIssue, SlotFlashPolicy, TransferProgress,
  UsbConnectionMode,
} from "./types";
import type { ConnectedUsbSession } from "./webusbTransport";

type ProgressArg = ((progress: TransferProgress) => void) | FastbootTransferOptions;

const MD5_HEX_LENGTH = 32;
const SHA256_HEX_LENGTH = 64;
const SAMPLE_PROGRESS: TransferProgress = {
  phase: "Transfer", transferredBytes: 16, totalBytes: 16, percent: 100, bytesPerSecond: 1600,
};
const FULL_FALLBACK: NonNullable<FlashStep["fallbackStep"]> = {
  artifactUrl: "https://example.invalid/full.zip", artifactFilename: "full.zip",
  artifactSize: 100, artifactMd5: "",
};
const CHECKPOINT_STATUSES = ["running", "waiting-user", "running", "done"];
const BASE_PLAN: Omit<FlashPlan, "steps" | "issues"> = {
  deviceCodename: "cheetah", mode: "clean", topology: "ab-vab",
  cliCommands: [], requiresDestructiveConfirm: false, destructiveSummary: null,
};

const noopAsync = async () => undefined;
const EMPTY_IN: USBInTransferResult = { status: "ok", data: new DataView(new ArrayBuffer(0)) };
const EMPTY_OUT: USBOutTransferResult = { bytesWritten: 0, status: "ok" };
const MOCK_USB_DEVICE: USBDevice = {
  vendorId: 0x18d1, productId: 0x4ee0, deviceClass: 0, deviceSubclass: 0, deviceProtocol: 0,
  manufacturerName: "Test", productName: "Device", serialNumber: "SN-01",
  configuration: null, configurations: [], opened: true, open: noopAsync, close: noopAsync,
  selectConfiguration: noopAsync, claimInterface: noopAsync, releaseInterface: noopAsync,
  selectAlternateInterface: noopAsync, clearHalt: noopAsync, reset: noopAsync,
  transferIn: async () => EMPTY_IN, transferOut: async () => EMPTY_OUT,
};

class MockFastbootClient extends FastbootWebUsbClient {
  constructor(private readonly operations: string[]) {
    super(MOCK_USB_DEVICE);
  }
  private record(tag: string, progressArg?: ProgressArg): void {
    this.operations.push(tag);
    const onProgress = typeof progressArg === "function" ? progressArg : progressArg?.onProgress;
    onProgress?.(SAMPLE_PROGRESS);
  }
  override async getVar(): Promise<string | null> {
    return null;
  }
  override async probeDevice(): Promise<LiveDeviceInfo> {
    this.operations.push("check:fastboot");
    return buildLiveDeviceInfoFromProps("fastboot", "SN-01", { "ro.product.device": "cheetah" });
  }
  override async flashPartition(
    partition: string,
    blob: Blob,
    slot: SlotFlashPolicy,
    info: LiveDeviceInfo,
    progressArg?: ProgressArg,
  ): Promise<void> {
    this.record(`fb:${partition}:${slot}:${blob.size}:${Boolean(info)}`, progressArg);
  }
  override async wipeSuper(blob: Blob, name: string, progressArg?: ProgressArg): Promise<void> {
    this.record(`wipe:${name}:${blob.size}`, progressArg);
  }
  override async reboot(target: "bootloader" | "fastboot" | "recovery" | "system") {
    this.operations.push(`reboot:${target}`);
  }
}

class MockAdbClient extends AdbWebUsbClient {
  constructor(
    private readonly operations: string[],
    private readonly onSideload?: (blob: Blob) => Promise<void>,
  ) {
    super(MOCK_USB_DEVICE);
  }
  override async sideload(blob: Blob, onProgress?: (progress: TransferProgress) => void) {
    this.operations.push(`sideload:${blob.size}`);
    if (this.onSideload) {
      await this.onSideload(blob);
    } else {
      onProgress?.(SAMPLE_PROGRESS);
    }
  }
}

function createOpfsDirectory(
  storedFiles: Map<string, Uint8Array<ArrayBuffer>[]>, removedNames: string[],
) {
  return {
    getFileHandle: async (name: string) => {
      const chunks = storedFiles.get(name) ?? [];
      storedFiles.set(name, chunks);
      return {
        createWritable: async () => ({
          write: async (bytes: Uint8Array<ArrayBuffer>) => {
            chunks.push(new Uint8Array(bytes));
          },
          close: noopAsync,
          abort: noopAsync,
        }),
        getFile: async () => new Blob(chunks),
      };
    },
    removeEntry: async (name: string) => {
      storedFiles.delete(name);
      removedNames.push(name);
    },
  };
}

async function withMockEnv<T>(
  respond: (url: string) => string,
  run: (files: Map<string, unknown>, removed: string[], getFetches: () => number) => Promise<T>,
): Promise<T> {
  let fetchCount = 0;
  const storedFiles = new Map<string, Uint8Array<ArrayBuffer>[]>();
  const removedNames: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCount += 1;
    return new Response(respond(String(input)), { status: 200 });
  }) as typeof globalThis.fetch;
  const storage = { getDirectory: async () => createOpfsDirectory(storedFiles, removedNames) };
  Object.defineProperty(globalThis, "navigator", {
    value: { storage }, configurable: true, writable: true,
  });
  try {
    return await run(storedFiles, removedNames, () => fetchCount);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
  }
}

function createSession(
  mode: UsbConnectionMode, operations: string[], onSideload?: (blob: Blob) => Promise<void>,
): ConnectedUsbSession {
  const isFastboot = mode === "fastboot" || mode === "fastbootd";
  return {
    kind: isFastboot ? "fastboot" : "adb",
    usbDevice: MOCK_USB_DEVICE,
    ...(isFastboot
      ? { fastboot: new MockFastbootClient(operations) }
      : { adb: new MockAdbClient(operations, onSideload) }),
    info: buildLiveDeviceInfoFromProps(mode, "SN-01", { "ro.product.device": "cheetah" }),
    close: async () => {
      operations.push("close");
    },
  };
}

function createHarness(
  initialSession: ConnectedUsbSession | null,
  onWaitingUser: RunnerCallbacks["onWaitingUser"] = async () => undefined,
) {
  const statuses: Record<string, string[]> = {};
  const progressEvents: Array<TransferProgress | null> = [];
  const logs: string[] = [];
  const fallbackEvents: string[] = [];
  const callbacks: RunnerCallbacks = {
    onStepStatus: (stepId, status, error) => {
      const entries = statuses[stepId] ?? [];
      entries.push(error ? `${status}:${error}` : status);
      statuses[stepId] = entries;
    },
    onProgress: (entry) => {
      progressEvents.push(entry);
    },
    onLog: (level, message) => {
      logs.push(`${level}:${message}`);
    },
    onDeviceChanged: () => undefined,
    onWaitingUser,
    onDeltaFallbackSuggested: (step, reason) => {
      fallbackEvents.push(`${step.id}:${reason}`);
    },
  };
  const harness = {
    session: initialSession,
    statuses,
    progressEvents,
    logs,
    fallbackEvents,
    run: (
      steps: FlashStep[],
      signal = new AbortController().signal,
      issues: PreFlightIssue[] = [],
    ) => executeFlashPlan(
      { ...BASE_PLAN, issues, steps },
      () => harness.session,
      (nextSession) => {
        harness.session = nextSession;
      },
      callbacks,
      signal,
    ),
  };
  return harness;
}

function makeStep(
  id: string,
  type: FlashStep["type"],
  extra?: Partial<FlashStep>,
  filename?: string,
): FlashStep {
  const step: FlashStep = { id, type, title: id, detail: id };
  if (filename) {
    step.artifactUrl = `https://example.invalid/${filename}`;
    step.artifactFilename = filename;
  }
  return { ...step, ...extra };
}

describe("executeFlashPlan", () => {
  it("runs clean-flash steps end-to-end, verifies checksums, and cleans up OPFS", async () => {
    const operations: string[] = [];
    const romPayload = "axion-rom-payload";
    const romMd5 = createHash("md5").update(romPayload).digest("hex");
    const harness = createHarness(createSession("fastboot", operations), async () => {
      harness.session = createSession("adb-sideload", operations);
    });
    const respond = (url: string) => (url.endsWith("boot.img") ? "boot-bytes" : romPayload);
    await withMockEnv(respond, async (storedFiles, removedNames, getFetchCount) => {
      const result = await harness.run([
        makeStep("check", "check-device", { requiredUsbMode: ["fastboot"] }),
        makeStep("dl-boot", "download-artifact", {
          artifactMd5: "a".repeat(SHA256_HEX_LENGTH),
        }, "boot.img"),
        makeStep("fl-boot", "fastboot-flash", { partition: "boot" }, "boot.img"),
        makeStep("reboot", "reboot-device", { rebootTarget: "recovery" }),
        makeStep("checkpoint", "manual-checkpoint"),
        makeStep("dl-rom", "download-artifact", { artifactMd5: romMd5 }, "rom.zip"),
        makeStep("verify-rom", "verify-artifact", { artifactMd5: romMd5 }, "rom.zip"),
        makeStep("sideload", "adb-sideload", undefined, "rom.zip"),
        makeStep("done", "complete"),
      ]);
      assert.deepEqual(result, { succeeded: true });
      assert.equal(getFetchCount(), 2);
      assert.equal(storedFiles.size, 0);
      assert.equal(removedNames.length, 2);
      assert.equal(harness.progressEvents.at(-1), null);
      assert.deepEqual(operations, [
        "check:fastboot", "fb:boot:active:10:true", "reboot:recovery", "close",
        `sideload:${romPayload.length}`, "close",
      ]);
      assert.deepEqual(harness.statuses["checkpoint"], CHECKPOINT_STATUSES);
      assert.ok(harness.logs.includes("success:Flashing finished."));
    });
  });

  it("caches local downloads, downloads on cache miss, and rejects missing artifacts", async () => {
    const operations: string[] = [];
    const harness = createHarness(createSession("fastboot", operations));
    const localBoot = new File(["local-boot"], "boot.img");
    await withMockEnv(() => "remote-vendor", async (storedFiles, removedNames, getFetchCount) => {
      const cacheResult = await harness.run([
        makeStep("dl-local", "download-artifact", { localFile: localBoot }),
        makeStep("fl-local", "fastboot-flash", {
          partition: "boot", artifactFilename: "boot.img",
        }),
        makeStep("fl-miss", "fastboot-flash", { partition: "vendor_boot" }, "vendor.img"),
      ]);
      assert.deepEqual(cacheResult, { succeeded: true });
      assert.equal(getFetchCount(), 1);
      assert.equal(storedFiles.size, 0);
      assert.equal(removedNames.length, 1);
      assert.deepEqual(operations, ["fb:boot:active:10:true", "fb:vendor_boot:active:13:true"]);
    });
    const missing = await harness.run([
      makeStep("fl-none", "fastboot-flash", { partition: "dtbo" }),
    ]);
    assert.equal(missing.succeeded, false);
    assert.match(missing.errorMessage ?? "", /No file or downloaded artifact/i);
  });

  it("cleans up OPFS on MD5 mismatch and rejects corrupted local verify-artifact", async () => {
    const harness = createHarness(null);
    await withMockEnv(() => "corrupt-bytes", async (storedFiles, removedNames) => {
      const badMd5 = "0".repeat(MD5_HEX_LENGTH);
      const mismatchResult = await harness.run([
        makeStep("dl-bad", "download-artifact", { artifactMd5: badMd5 }, "rom.zip"),
      ]);
      assert.equal(mismatchResult.succeeded, false);
      assert.equal(mismatchResult.failedStepId, "dl-bad");
      assert.equal(storedFiles.size, 0);
      assert.equal(removedNames.length, 1);
    });
    const badLocal = await harness.run([
      makeStep("verify-local", "verify-artifact", {
        localFile: new File(["payload"], "ota.zip"),
        artifactMd5: "f".repeat(MD5_HEX_LENGTH),
      }),
    ]);
    assert.equal(badLocal.succeeded, false);
    assert.match(badLocal.errorMessage ?? "", /MD5 mismatch/i);
  });

  it("offers delta fallback once on sideload error and suppresses on abort", async () => {
    const operations: string[] = [];
    const failSideload = () => Promise.reject(new Error("footer is wrong"));
    const deltaHarness = createHarness(createSession("adb-sideload", operations, failSideload));
    await withMockEnv(() => "delta-bytes", async (storedFiles, removedNames) => {
      const result = await deltaHarness.run([
        makeStep("download", "download-artifact", undefined, "delta.zip"),
        makeStep("sideload", "adb-sideload", { fallbackStep: FULL_FALLBACK }, "delta.zip"),
        makeStep("done", "complete"),
      ]);
      assert.equal(result.succeeded, false);
      assert.equal(result.failedStepId, "sideload");
      assert.deepEqual(deltaHarness.fallbackEvents, ["sideload:footer is wrong"]);
      assert.equal(storedFiles.size, 0);
      assert.equal(removedNames.length, 1);
    });
    const controller = new AbortController();
    const abortHarness = createHarness(createSession("adb-sideload", [], async () => {
      controller.abort();
      throw new DOMException("Transfer cancelled", "NetworkError");
    }));
    const abortResult = await abortHarness.run([
      makeStep("sideload", "adb-sideload", {
        fallbackStep: FULL_FALLBACK, localFile: new File(["delta"], "delta.zip"),
      }),
    ], controller.signal);
    assert.equal(abortResult.succeeded, false);
    assert.deepEqual(abortHarness.fallbackEvents, []);
  });

  it("handles pre-aborted signals, waiting checkpoints, blockers, and invalid types", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const harness = createHarness(null);
    const abortedResult = await harness.run([makeStep("done", "complete")], preAborted.signal);
    assert.equal(abortedResult.succeeded, false);
    assert.equal(abortedResult.errorMessage, "Flashing stopped by user.");

    const blocker: PreFlightIssue = {
      id: "locked", severity: "blocker", title: "Bootloader locked", detail: "Unlock first.",
    };
    const blockedResult = await harness.run([makeStep("done", "complete")], undefined, [blocker]);
    const emptyResult = await harness.run([]);
    assert.equal(blockedResult.succeeded, false);
    assert.match(
      blockedResult.errorMessage ?? "",
      /Cannot start flashing while blocking issue\(s\) remain: Bootloader locked/,
    );
    assert.equal(emptyResult.succeeded, false);

    const invalidTypeStep: FlashStep = makeStep("bad", "complete");
    Object.defineProperty(invalidTypeStep, "type", { value: "unknown-step" });
    const invalidTypeResult = await harness.run([invalidTypeStep]);
    assert.equal(invalidTypeResult.succeeded, false);
    assert.match(invalidTypeResult.errorMessage ?? "", /Unsupported flash step type/i);

    const checkpointController = new AbortController();
    const checkpointHarness = createHarness(null, () => {
      checkpointController.abort();
      return new Promise<void>(() => undefined);
    });
    const checkpointResult = await checkpointHarness.run(
      [makeStep("checkpoint-abort", "manual-checkpoint")],
      checkpointController.signal,
    );
    assert.equal(checkpointResult.succeeded, false);
    assert.equal(checkpointResult.failedStepId, "checkpoint-abort");
  });
});
