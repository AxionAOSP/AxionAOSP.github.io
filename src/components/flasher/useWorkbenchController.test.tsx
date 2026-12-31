// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  DeviceReleaseBundle,
  FlashPlan,
  LiveDeviceInfo,
  OfficialDeviceSummary,
} from "@/lib/flasher/types";
import { cleanupActiveTestDom, installTestDom, renderInAct } from "./domTestHarness";
import {
  buildConfirmDialogProps,
  EMPTY_CDN_IMAGES,
  EMPTY_STEP_ERRORS,
  EMPTY_STEP_STATUSES,
  matchConnectedOfficialDevice,
  RECOVERY_TO_REBOOT,
  resolveEffectiveProfile,
  useWorkbenchState,
  type RebootConfirmState,
  type RunControllerState,
  type WorkbenchState,
} from "./useWorkbenchController";

const CHEETAH: OfficialDeviceSummary = {
  codename: "cheetah",
  name: "Pixel 7 Pro",
  brand: "Google",
  status: "active",
  maintainer_ids: ["maint"],
  ota: {
    gms: "https://example.com/ota/GMS/cheetah.json",
    vanilla: "https://example.com/ota/VANILLA/cheetah.json",
  },
};

const PANTHER: OfficialDeviceSummary = {
  ...CHEETAH,
  codename: "panther",
  name: "Pixel 7",
  ota: { gms: "https://example.com/ota/GMS/panther.json" },
};

function makeLive(overrides: Partial<LiveDeviceInfo> = {}): LiveDeviceInfo {
  return {
    mode: "fastboot",
    serial: "SER-100",
    product: "cheetah",
    codename: "cheetah",
    bootloaderUnlocked: true,
    secure: false,
    maxDownloadSize: 268435456,
    slotCount: 2,
    currentSlot: "a",
    isUserspace: false,
    hasDynamicPartitions: true,
    isVirtualAb: true,
    snapshotUpdateStatus: null,
    superPartitionName: "super",
    installedVersion: null,
    installedDisplayVersion: null,
    installedFlavor: null,
    installedReleaseType: null,
    installedIncremental: null,
    installedBuildDateUtc: null,
    detectedTopology: "ab-vab",
    rawProperties: {},
    ...overrides,
  };
}

function makeBundle(device: OfficialDeviceSummary): DeviceReleaseBundle {
  return {
    device,
    profile: getDeviceFlashProfile(device.codename),
    gmsReleases: [],
    vanillaReleases: [],
    cdnFiles: [],
    cdnSnapshots: [],
    cdnDeltaPackages: [],
    cdnFirmwarePackages: [],
    cdnFastbootPackages: [],
    cdnPartitionImages: {},
    cdnError: null,
  };
}

function makeRunState(overrides: Partial<RunControllerState> = {}): RunControllerState {
  return {
    executedPlanKey: null,
    confirmOpen: false,
    startFlash: () => undefined,
    confirmFlash: () => undefined,
    cancelConfirm: () => undefined,
    ...overrides,
  };
}

function makeRebootState(overrides: Partial<RebootConfirmState> = {}): RebootConfirmState {
  return {
    open: false,
    target: null,
    requestReboot: () => undefined,
    confirmReboot: () => undefined,
    cancelReboot: () => undefined,
    ...overrides,
  };
}

function makeMinimalPlan(summary = "Wipes userdata"): FlashPlan {
  return {
    deviceCodename: "cheetah",
    mode: "clean",
    topology: "ab-vab",
    issues: [],
    steps: [],
    cliCommands: [],
    requiresDestructiveConfirm: true,
    destructiveSummary: summary,
  };
}

describe("useWorkbenchController helpers", () => {
  it("exposes stable empty defaults and recovery reboot mappings", () => {
    assert.deepEqual(EMPTY_CDN_IMAGES, {});
    assert.deepEqual(EMPTY_STEP_STATUSES, {});
    assert.deepEqual(EMPTY_STEP_ERRORS, {});
    assert.equal(RECOVERY_TO_REBOOT["reboot-bootloader"], "bootloader");
    assert.equal(RECOVERY_TO_REBOOT["reboot-recovery"], "recovery");
    assert.equal(RECOVERY_TO_REBOOT["reboot-sideload"], "sideload");
  });

  it("matches connected official device by selected, codename, or product", () => {
    assert.equal(matchConnectedOfficialDevice(CHEETAH, [CHEETAH, PANTHER], null), null);
    assert.equal(
      matchConnectedOfficialDevice(
        CHEETAH,
        [CHEETAH, PANTHER],
        makeLive({ codename: " ", product: " " })
      ),
      null
    );
    assert.equal(
      matchConnectedOfficialDevice(
        CHEETAH,
        [PANTHER],
        makeLive({ codename: "CHEETAH", product: "other" })
      ),
      CHEETAH
    );
    assert.equal(
      matchConnectedOfficialDevice(
        CHEETAH,
        [CHEETAH, PANTHER],
        makeLive({ codename: "unknown", product: "PANTHER" })
      ),
      PANTHER
    );
    assert.equal(
      matchConnectedOfficialDevice(
        null,
        [CHEETAH, PANTHER],
        makeLive({ codename: "panther", product: "other" })
      ),
      PANTHER
    );
    assert.equal(
      matchConnectedOfficialDevice(
        CHEETAH,
        [CHEETAH, PANTHER],
        makeLive({ codename: "panther", product: "cheetah" })
      ),
      PANTHER
    );
    assert.equal(
      matchConnectedOfficialDevice(
        CHEETAH,
        [PANTHER],
        makeLive({ codename: "unknown", product: "cheetah" })
      ),
      CHEETAH
    );
  });

  it("resolves effective profile from bundle, selected device, or local fallback", () => {
    assert.equal(resolveEffectiveProfile(null, null, "clean", 0, null), null);
    assert.equal(resolveEffectiveProfile(null, null, "local-package", 0, null), null);

    const bundle = makeBundle(CHEETAH);
    assert.equal(
      resolveEffectiveProfile(bundle, PANTHER, "clean", 0, makeLive()),
      bundle.profile
    );

    const selectedProfile = resolveEffectiveProfile(
      null,
      PANTHER,
      "clean",
      0,
      makeLive({ codename: "panther", product: "panther" })
    );
    assert.equal(selectedProfile?.codename, "panther");

    const localProfile = resolveEffectiveProfile(
      null,
      null,
      "local-package",
      1,
      makeLive({ codename: "a52sxq", product: "a52sxq", mode: "adb-sideload" })
    );
    assert.ok(localProfile !== null);

    const samsungProfile = resolveEffectiveProfile(
      makeBundle(PANTHER),
      PANTHER,
      "clean",
      0,
      makeLive({
        codename: "panther",
        product: "panther",
        mode: "adb-recovery",
        detectedTopology: "samsung-recovery-only",
        rawProperties: { "ro.product.manufacturer": "samsung" },
      })
    );
    assert.equal(samsungProfile?.topology, "samsung-recovery-only");
    assert.equal(samsungProfile?.supportsFastboot, false);
    assert.equal(samsungProfile?.recoveryEntry, "recovery-only");
    assert.equal(samsungProfile?.supportsVirtualAb, false);
    assert.equal(samsungProfile?.supportsDynamicPartitions, true);
  });

  it("builds destructive flash and primary reboot dialog props", () => {
    let flashConfirmed = 0;
    let flashCancelled = 0;
    const flashProps = buildConfirmDialogProps(
      makeMinimalPlan("Erase all user data"),
      "Pixel 7 Pro (cheetah) [SER-100]",
      makeRunState({
        confirmOpen: true,
        confirmFlash: () => {
          flashConfirmed += 1;
        },
        cancelConfirm: () => {
          flashCancelled += 1;
        },
      }),
      makeRebootState({ open: true, target: "recovery" })
    );
    assert.equal(flashProps.open, true);
    assert.equal(flashProps.tone, "destructive");
    assert.equal(flashProps.summary, "Erase all user data");
    assert.equal(flashProps.confirmLabel, "Start flashing");
    flashProps.onConfirm();
    flashProps.onCancel();
    assert.equal(flashConfirmed, 1);
    assert.equal(flashCancelled, 1);

    const fallbackSummaryProps = buildConfirmDialogProps(
      null,
      "Connected device",
      makeRunState({ confirmOpen: true }),
      makeRebootState()
    );
    assert.equal(
      fallbackSummaryProps.summary,
      "This will modify phone storage and cannot be undone."
    );

    const rebootProps = buildConfirmDialogProps(
      null,
      "Pixel 7 Pro (cheetah)",
      makeRunState(),
      makeRebootState({ open: true, target: "fastboot" })
    );
    assert.equal(rebootProps.open, true);
    assert.equal(rebootProps.tone, "primary");
    assert.equal(rebootProps.title, "Reboot to fastbootd?");
    assert.equal(rebootProps.confirmLabel, "Reboot to fastbootd");

    const closedProps = buildConfirmDialogProps(
      null,
      "Connected device",
      makeRunState(),
      makeRebootState()
    );
    assert.equal(closedProps.open, false);
    assert.equal(closedProps.title, "Confirm reboot");
  });
});

describe("useWorkbenchState hook lifecycle", () => {
  afterEach(cleanupActiveTestDom);

  it("handles OPFS locks, auto-select sync, mismatch blocking, and confirmations", async () => {
    const dom = installTestDom();
    const locks: Array<[string, string | undefined, AbortSignal | undefined]> = [];
    const commands: string[] = [];
    let nextReply: Uint8Array | null = null;
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const noop = async () => undefined;
    const makeUsb = (product: string) => {
      const ep = (direction: "in" | "out", endpointNumber: number) => ({
        direction, type: "bulk", endpointNumber, packetSize: 512,
      });
      const alt = {
        alternateSetting: 0, interfaceClass: 0xff, interfaceSubclass: 0x42,
        interfaceProtocol: 0x03, endpoints: [ep("in", 1), ep("out", 2)],
      };
      let opened = false;
      const cfg = {
        configurationValue: 1,
        interfaces: [{ interfaceNumber: 0, alternate: alt, alternates: [alt] }],
      };
      const vars: Record<string, string> = {
        "getvar:product": product, "getvar:is-userspace": "no", "getvar:unlocked": "yes",
        "getvar:current-slot": "a", "getvar:slot-count": "2", "getvar:max-download-size": "65536",
      };
      return {
        vendorId: 0x18d1, productId: 0x4ee0, serialNumber: "SER123",
        configuration: cfg, configurations: [cfg],
        get opened() {
          return opened;
        },
        open: async () => {
          opened = true;
        },
        close: async () => {
          opened = false;
        },
        selectConfiguration: noop,
        selectAlternateInterface: noop,
        claimInterface: noop,
        releaseInterface: noop,
        transferOut: async (_ep: number, data: BufferSource) => {
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const cmd = dec.decode(bytes);
          commands.push(cmd);
          nextReply = enc.encode(cmd in vars ? `OKAY${vars[cmd]}` : "OKAY");
          return { bytesWritten: bytes.byteLength, status: "ok" as const };
        },
        transferIn: async () => {
          const out = nextReply ?? enc.encode("OKAY");
          nextReply = null;
          const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
          return { data: view, status: "ok" as const };
        },
      } as unknown as USBDevice;
    };
    const origLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    const origUsb = Object.getOwnPropertyDescriptor(navigator, "usb");
    const origFetch = globalThis.fetch;
    let usbDevices: USBDevice[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async (name: string, opts: LockOptions, cb: (l: Lock | null) => unknown) => {
          locks.push([name, opts.mode, opts.signal]);
          return cb({ name, mode: opts.mode ?? "exclusive" } as Lock);
        },
      },
    });
    Object.defineProperty(navigator, "usb", {
      configurable: true,
      value: {
        getDevices: async () => usbDevices,
        requestDevice: async () => {
          if (!usbDevices[0]) throw new Error("no device");
          return usbDevices[0];
        },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ devices: [CHEETAH, PANTHER] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    let current: WorkbenchState | null = null;
    const step = async (fn: () => unknown) => {
      await act(async () => {
        await fn();
      });
    };
    const flush = (ticks = 6) =>
      step(async () => {
        for (let i = 0; i < ticks; i += 1) await Promise.resolve();
      });
    function Inner() {
      current = useWorkbenchState([CHEETAH, PANTHER]);
      return null;
    }
    const renderQuery = (query: string) =>
      renderInAct(
        dom.root,
        <SearchParamsContext.Provider value={new URLSearchParams(query)}>
          <Inner />
        </SearchParamsContext.Provider>
      );
    const state = () => {
      if (!current) throw new Error("expected workbench state");
      return current;
    };
    let releaseZip: () => void = () => undefined;
    try {
      renderQuery("");
      await flush();
      assert.equal(state().isConnected, false);
      assert.equal(state().plan, null);
      assert.equal(state().showSteps, true);
      assert.equal(state().confirmDevice, "Connected device");
      assert.ok(locks.some(([n, m]) => n === "axion-opfs-flash" && m === "exclusive"));
      await step(() => {
        state().rebootConfirm.requestReboot("bootloader");
        state().run.startFlash();
        state().clearLogs();
      });
      assert.equal(state().rebootConfirm.open, false);
      assert.equal(state().run.confirmOpen, false);
      assert.deepEqual(state().logs, []);
      usbDevices = [makeUsb("panther")];
      await step(() => state().execution.handleConnectUsb());
      await flush();
      assert.equal(state().isConnected, true);
      assert.equal(state().connectedDevice?.codename, "panther");
      assert.equal(state().catalog.selectedDevice?.codename, "panther");
      const zipWait = new Promise<void>((resolve) => {
        releaseZip = resolve;
      });
      const heldZip = new File([new Uint8Array(32)], "update.zip");
      const origSlice = heldZip.slice.bind(heldZip);
      heldZip.slice = (start?: number, end?: number, contentType?: string) => {
        const chunk = origSlice(start, end, contentType);
        const origAb = chunk.arrayBuffer.bind(chunk);
        chunk.arrayBuffer = async () => {
          await zipWait;
          return origAb();
        };
        return chunk;
      };
      await step(() => {
        state().catalog.setMode("local-package");
        state().catalog.setLocalPackages([{ file: heldZip, type: "fastboot-updatepackage" }]);
      });
      await flush();
      assert.equal(state().plan?.requiresDestructiveConfirm, true);
      await step(() => state().run.startFlash());
      assert.equal(state().run.confirmOpen, true);
      await step(() => state().run.cancelConfirm());
      assert.equal(state().run.confirmOpen, false);
      await step(() => state().run.startFlash());
      assert.equal(state().run.confirmOpen, true);
      await step(() => state().run.confirmFlash());
      await flush();
      assert.equal(state().execution.isRunning, true);
      const shared = locks.find(([n, m]) => n === "axion-opfs-flash" && m === "shared");
      assert.ok(shared && shared[2] && !shared[2].aborted);
      await step(() => {
        state().execution.handleCancelFlash();
        releaseZip();
      });
      await flush(12);
      assert.equal(state().execution.isRunning, false);
      assert.equal(shared?.[2]?.aborted, true);
      await step(() => state().run.startFlash());
      assert.equal(state().run.confirmOpen, true);
      renderQuery("device=cheetah");
      await flush();
      assert.equal(state().mismatchedDevice, "panther");
      assert.equal(state().isConnected, false);
      assert.equal(state().activeLive, null);
      await step(() => state().run.startFlash());
      assert.equal(state().run.confirmOpen, false);
      renderQuery("");
      await flush();
      await step(() => state().rebootConfirm.requestReboot("bootloader"));
      assert.equal(state().rebootConfirm.open, true);
      await step(() => state().rebootConfirm.cancelReboot());
      assert.equal(state().rebootConfirm.open, false);
      await step(() => state().rebootConfirm.requestReboot("bootloader"));
      await step(() => state().rebootConfirm.confirmReboot());
      assert.equal(state().rebootConfirm.open, false);
      assert.ok(commands.includes("reboot-bootloader"));
    } finally {
      releaseZip();
      if (origLocks) Object.defineProperty(navigator, "locks", origLocks);
      else Reflect.deleteProperty(navigator, "locks");
      if (origUsb) Object.defineProperty(navigator, "usb", origUsb);
      else Reflect.deleteProperty(navigator, "usb");
      globalThis.fetch = origFetch;
    }
  });
});
