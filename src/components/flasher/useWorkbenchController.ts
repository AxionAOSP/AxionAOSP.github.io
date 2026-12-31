// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDeviceFlashProfile, SAMSUNG_RECOVERY_HINT } from "@/lib/flasher/deviceProfiles";
import { cleanupStaleOpfsTempFiles } from "@/lib/flasher/opfsDownload";
import { buildFlashPlan, type FlashPlanRequest } from "@/lib/flasher/planner";
import { resolveEffectiveTopology } from "@/lib/flasher/plannerChecks";
import type {
  CdnFileEntry, DeviceFlashProfile, DeviceReleaseBundle, FlashMode, FlashPlan,
  LiveDeviceInfo, LogEntry, OfficialDeviceSummary, PreFlightRecoveryAction, StepRuntimeStatus,
} from "@/lib/flasher/types";
import type { ConfirmActionDialogProps } from "./ConfirmActionDialog";
import { getConfirmPlanKey, type FlashStartOutcome } from "./flasherExecutionRunner";
import type { QuickRebootTarget } from "./flasherFallbackActions";
import { isStepRebootSupported, STEP_REBOOT_LABELS } from "./stepRebootHelpers";
import {
  buildFallbackLocalDevice, useFlasherCatalog, type UseFlasherCatalogResult,
} from "./useFlasherCatalog";
import { useFlasherExecution, type UseFlasherExecutionResult } from "./useFlasherExecution";

type PlanInput = Omit<FlashPlanRequest, "device" | "profile"> & {
  selectedDevice: OfficialDeviceSummary | null;
  profile: DeviceFlashProfile | null;
  isBundleBlocked: boolean;
};

interface DerivedPlan {
  plan: FlashPlan | null;
  confirmKey: string | null;
  selectionKey: string;
}

export interface RunControllerState {
  executedPlanKey: string | null;
  confirmOpen: boolean;
  startFlash: () => void;
  confirmFlash: () => void;
  cancelConfirm: () => void;
}

export interface RebootConfirmState {
  open: boolean;
  target: QuickRebootTarget | null;
  requestReboot: (target: QuickRebootTarget) => void;
  confirmReboot: () => void;
  cancelReboot: () => void;
}

export type ConfirmDialogBuildResult = ConfirmActionDialogProps;

export interface WorkbenchState {
  catalog: UseFlasherCatalogResult;
  execution: UseFlasherExecutionResult;
  logs: LogEntry[];
  clearLogs: () => void;
  activeLive: LiveDeviceInfo | null;
  isConnected: boolean;
  connectedDevice: OfficialDeviceSummary | null;
  mismatchedDevice: string | null;
  activeDevice: OfficialDeviceSummary | null;
  activeBundle: DeviceReleaseBundle | null;
  bundleLoading: boolean;
  bundleBlocked: boolean;
  profile: DeviceFlashProfile | null;
  plan: FlashPlan | null;
  run: RunControllerState;
  rebootConfirm: RebootConfirmState;
  showSteps: boolean;
  confirmDevice: string;
}

interface RebootConfirmOptions {
  canReboot: boolean;
  usbKey: string | null;
  liveDevice: LiveDeviceInfo | null;
  profile: DeviceFlashProfile | null;
  blockedByFlashDialog: boolean;
  onReboot: (target: QuickRebootTarget) => Promise<void>;
}

const MAX_LOG_ENTRIES = 250;
const OPFS_FLASH_LOCK = "axion-opfs-flash";
const DEFAULT_CONFIRM_SUMMARY = "This will modify phone storage and cannot be undone.";

export const EMPTY_CDN_IMAGES: Record<string, CdnFileEntry> = {};
export const EMPTY_STEP_STATUSES: Record<string, StepRuntimeStatus> = {};
export const EMPTY_STEP_ERRORS: Record<string, string> = {};

export const RECOVERY_TO_REBOOT: Readonly<
  Partial<Record<PreFlightRecoveryAction, QuickRebootTarget>>
> = {
  "reboot-bootloader": "bootloader",
  "reboot-recovery": "recovery",
  "reboot-sideload": "sideload",
};

const REBOOT_MODE_DESCRIPTIONS: Readonly<Record<QuickRebootTarget, string>> = {
  bootloader: "Bootloader Fastboot mode",
  fastboot: "Fastbootd mode",
  recovery: "Recovery mode",
  sideload: "ADB Sideload mode",
  system: "Android",
};

const localFileTokens = new WeakMap<File, number>();
let nextLocalFileToken = 0;

export function matchConnectedOfficialDevice(
  selectedDevice: OfficialDeviceSummary | null,
  devices: readonly OfficialDeviceSummary[],
  activeLive: LiveDeviceInfo | null
): OfficialDeviceSummary | null {
  if (!activeLive) return null;
  const code = activeLive.codename.trim().toLowerCase();
  const prod = activeLive.product.trim().toLowerCase();
  if (!code && !prod) return null;
  const selKey = selectedDevice?.codename.trim().toLowerCase();
  if (code) {
    if (selectedDevice && selKey === code) return selectedDevice;
    const byCode = devices.find((d) => d.codename.trim().toLowerCase() === code);
    if (byCode) return byCode;
  }
  if (prod) {
    if (selectedDevice && selKey === prod) return selectedDevice;
    return devices.find((d) => d.codename.trim().toLowerCase() === prod) ?? null;
  }
  return null;
}

export function resolveEffectiveProfile(
  bundle: DeviceReleaseBundle | null,
  selectedDevice: OfficialDeviceSummary | null,
  mode: FlashMode,
  localCount: number,
  activeLive: LiveDeviceInfo | null
): DeviceFlashProfile | null {
  const fallbackCode = activeLive?.codename.trim() || activeLive?.product.trim() || "local";
  let base: DeviceFlashProfile | null = null;
  if (bundle) {
    base = bundle.profile;
  } else if (selectedDevice) {
    base = getDeviceFlashProfile(selectedDevice.codename);
  } else if (mode === "local-package" && localCount > 0) {
    base = getDeviceFlashProfile(fallbackCode);
  }
  if (!base) return null;
  const topology = resolveEffectiveTopology(base, activeLive);
  if (topology === base.topology) return base;
  const isSamsung = topology === "samsung-recovery-only";
  const isDynamic =
    topology === "ab-vab" || topology === "ab-dynamic" ||
    topology === "a-only-dynamic" || isSamsung;
  return {
    ...base,
    topology,
    supportsFastboot: isSamsung ? false : base.supportsFastboot,
    recoveryEntry: isSamsung ? "recovery-only" : base.recoveryEntry,
    recoveryEntryHint: isSamsung ? SAMSUNG_RECOVERY_HINT : base.recoveryEntryHint,
    supportsDynamicPartitions: isDynamic,
    supportsVirtualAb: topology === "ab-vab",
  };
}

function useOpfsActiveLock(active: boolean) {
  useEffect(() => {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!active || !locks || typeof locks.request !== "function") return;
    const ctrl = new AbortController();
    const hold = new Promise<void>((resolve) => {
      ctrl.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    Promise.resolve()
      .then(() =>
        locks.request(OPFS_FLASH_LOCK, { mode: "shared", signal: ctrl.signal }, () => hold)
      )
      .catch(() => undefined);
    return () => {
      ctrl.abort();
    };
  }, [active]);
}

function useWorkbenchInfra() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const mountedRef = useRef(true);
  const isRunningRef = useRef(false);
  const logSeqRef = useRef(1);
  const appendLog = useCallback((level: LogEntry["level"], message: string) => {
    const id = logSeqRef.current++;
    const timestamp = new Date().toTimeString().slice(0, 8);
    setLogs((prev) => [...prev.slice(-(MAX_LOG_ENTRIES - 1)), { id, timestamp, level, message }]);
  }, []);
  const clearLogs = useCallback(() => setLogs([]), []);
  useEffect(() => {
    mountedRef.current = true;
    if (!isRunningRef.current) {
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      const cleanup = locks && typeof locks.request === "function"
        ? () =>
            locks.request(OPFS_FLASH_LOCK, { mode: "exclusive", ifAvailable: true }, (lock) =>
              lock ? cleanupStaleOpfsTempFiles() : undefined
            )
        : cleanupStaleOpfsTempFiles;
      Promise.resolve().then(cleanup).catch(() => undefined);
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return { logs, appendLog, clearLogs, mountedRef, isRunningRef };
}

function useDerivedPlan(input: PlanInput): DerivedPlan {
  const {
    selectedDevice, profile, liveDevice: live, isBundleBlocked, mode, flavor,
    selectedRelease, selectedCdnFile, localPackages, cdnPartitionImages,
    preferDelta, includeFirmwareOta, wipeSuper, slotOverride, failedDeltaIds,
  } = input;
  const plan = useMemo<FlashPlan | null>(() => {
    if (!profile || isBundleBlocked) return null;
    const hasLocal = mode === "local-package" && localPackages.length > 0;
    const device = selectedDevice ?? (hasLocal ? buildFallbackLocalDevice(live) : null);
    return device
      ? buildFlashPlan({
          device, profile, liveDevice: live, mode, flavor, selectedRelease, selectedCdnFile,
          localPackages, cdnPartitionImages, preferDelta, includeFirmwareOta, wipeSuper,
          slotOverride, failedDeltaIds,
        })
      : null;
  }, [
    selectedDevice, profile, live, isBundleBlocked, mode, flavor, selectedRelease,
    selectedCdnFile, localPackages, cdnPartitionImages, preferDelta, includeFirmwareOta,
    wipeSuper, slotOverride, failedDeltaIds,
  ]);
  const confirmKey = useMemo(() => {
    if (!plan || !live) return null;
    return JSON.stringify([
      getConfirmPlanKey(plan), live.serial, live.codename, live.product, live.mode,
    ]);
  }, [plan, live]);
  const localKey = input.localPackages
    .map((pkg) => {
      const token = localFileTokens.get(pkg.file) ?? ++nextLocalFileToken;
      localFileTokens.set(pkg.file, token);
      return [pkg.type, pkg.partitionName ?? "", pkg.file.name, pkg.file.size,
        pkg.file.lastModified, token].join(":");
    })
    .join("|");
  const selectionKey = [
    input.selectedDevice?.codename ?? "", input.mode, input.flavor, input.selectedRelease?.id ?? "",
    input.selectedRelease?.filename ?? "", input.selectedRelease?.url ?? "",
    input.selectedCdnFile?.name ?? "", input.selectedCdnFile?.absoluteUrl ?? "",
    input.selectedCdnFile?.checksum ?? "", localKey, live?.serial ?? "", live?.codename ?? "",
    live?.product ?? "", String(input.preferDelta), String(input.includeFirmwareOta),
    String(input.wipeSuper), input.slotOverride,
    Array.from(input.failedDeltaIds ?? []).sort().join(","),
  ].join("\u001f");
  return { plan, confirmKey, selectionKey };
}

function useRunController(
  canConfirm: boolean,
  derived: DerivedPlan,
  execution: UseFlasherExecutionResult
): RunControllerState {
  const { plan, confirmKey, selectionKey } = derived;
  const [executedPlanKey, setExecutedPlanKey] = useState<string | null>(null);
  const [confirmTargetKey, setConfirmTargetKey] = useState<string | null>(null);
  const { handleCancelConfirm, confirmOpen: executionConfirmOpen } = execution;
  const cancelConfirm = useCallback(() => {
    setConfirmTargetKey(null);
    handleCancelConfirm();
  }, [handleCancelConfirm]);
  const confirmOpen =
    executionConfirmOpen && canConfirm && Boolean(plan?.requiresDestructiveConfirm) &&
    confirmKey !== null && confirmKey === confirmTargetKey;
  if (confirmTargetKey !== null && !confirmOpen) {
    setConfirmTargetKey(null);
  }
  useEffect(() => {
    if (executionConfirmOpen && !confirmOpen) {
      handleCancelConfirm();
    }
  }, [executionConfirmOpen, confirmOpen, handleCancelConfirm]);
  const launch = (action: () => FlashStartOutcome, allowPrompt: boolean) => {
    const outcome = action();
    if (outcome === "started") {
      setConfirmTargetKey(null);
      setExecutedPlanKey(selectionKey);
    } else if (allowPrompt && outcome === "confirm") {
      setConfirmTargetKey(confirmKey);
    }
  };
  const startFlash = () => launch(() => execution.handleStartFlash(plan), true);
  const confirmFlash = () => {
    if (!plan || !canConfirm || confirmKey !== confirmTargetKey) {
      cancelConfirm();
      return;
    }
    setConfirmTargetKey(null);
    launch(() => execution.handleConfirmFlash(plan), false);
  };
  return { executedPlanKey, confirmOpen, startFlash, confirmFlash, cancelConfirm };
}

function useRebootConfirmController(opts: RebootConfirmOptions): RebootConfirmState {
  const { canReboot, usbKey, liveDevice, profile, blockedByFlashDialog, onReboot } = opts;
  const [pending, setPending] = useState<{
    target: QuickRebootTarget;
    usbKey: string;
  } | null>(null);
  const open =
    !blockedByFlashDialog && pending !== null && canReboot && liveDevice !== null &&
    usbKey !== null && pending.usbKey === usbKey &&
    isStepRebootSupported(pending.target, liveDevice, profile);
  if (pending !== null && !open) {
    setPending(null);
  }
  const requestReboot = useCallback(
    (target: QuickRebootTarget) => {
      if (blockedByFlashDialog || !canReboot || !liveDevice || !usbKey) return;
      if (!isStepRebootSupported(target, liveDevice, profile)) return;
      setPending({ target, usbKey });
    },
    [blockedByFlashDialog, canReboot, liveDevice, usbKey, profile]
  );
  const cancelReboot = useCallback(() => setPending(null), []);
  const confirmReboot = useCallback(() => {
    if (!open || !pending) {
      setPending(null);
      return;
    }
    const { target } = pending;
    setPending(null);
    onReboot(target).catch(() => undefined);
  }, [open, pending, onReboot]);
  return {
    open,
    target: open && pending ? pending.target : null,
    requestReboot,
    confirmReboot,
    cancelReboot,
  };
}

function useConnectedDeviceState(
  catalog: UseFlasherCatalogResult,
  execution: Pick<UseFlasherExecutionResult, "liveDevice" | "isRunning">
) {
  const rawLive =
    execution.liveDevice && execution.liveDevice.mode !== "disconnected"
      ? execution.liveDevice
      : null;
  const requested = catalog.requestedDevice;
  const liveMatchesRequested =
    !requested || !rawLive ||
    matchConnectedOfficialDevice(requested, [requested], rawLive) !== null;
  const mismatchedLive =
    !execution.isRunning && requested && rawLive && !liveMatchesRequested ? rawLive : null;
  const mismatchedDevice = mismatchedLive
    ? mismatchedLive.codename.trim() || mismatchedLive.product.trim() || "another device"
    : null;
  const activeLive = mismatchedLive ? null : rawLive;
  const isConnected = activeLive !== null;
  const connectedDevice = isConnected
    ? matchConnectedOfficialDevice(catalog.selectedDevice, catalog.devices, activeLive)
    : null;
  const syncTarget =
    !requested && connectedDevice && !execution.isRunning &&
    catalog.selectedDevice?.codename.toLowerCase() !== connectedDevice.codename.toLowerCase()
      ? connectedDevice.codename
      : null;
  const { autoSelectUsbDevice } = catalog;
  useEffect(() => {
    if (syncTarget) autoSelectUsbDevice(syncTarget);
  }, [syncTarget, autoSelectUsbDevice]);
  const activeDevice =
    execution.isRunning && catalog.selectedDevice ? catalog.selectedDevice : connectedDevice;
  const activeBundle =
    activeDevice &&
    catalog.activeBundle?.device.codename.toLowerCase() === activeDevice.codename.toLowerCase()
      ? catalog.activeBundle
      : null;
  const bundleLoading = activeDevice !== null && (catalog.bundleLoading || syncTarget !== null);
  const bundleBlocked =
    bundleLoading || (catalog.mode !== "local-package" && activeBundle === null);
  const localCount = catalog.localPackages.length;
  const profile = useMemo(
    () => resolveEffectiveProfile(activeBundle, activeDevice, catalog.mode, localCount, activeLive),
    [activeBundle, activeDevice, catalog.mode, localCount, activeLive]
  );
  return {
    activeLive, isConnected, connectedDevice, mismatchedDevice,
    activeDevice, activeBundle, bundleLoading, bundleBlocked, profile,
  };
}

export function buildConfirmDialogProps(
  plan: FlashPlan | null,
  confirmDevice: string,
  run: RunControllerState,
  rebootConfirm: RebootConfirmState
): ConfirmDialogBuildResult {
  if (run.confirmOpen) {
    return {
      open: true,
      tone: "destructive",
      title: "Confirm before flashing",
      summary: plan?.destructiveSummary ?? DEFAULT_CONFIRM_SUMMARY,
      deviceName: confirmDevice,
      confirmLabel: "Start flashing",
      onConfirm: run.confirmFlash,
      onCancel: run.cancelConfirm,
    };
  }
  const label = rebootConfirm.target ? STEP_REBOOT_LABELS[rebootConfirm.target] : null;
  const description =
    rebootConfirm.target ? REBOOT_MODE_DESCRIPTIONS[rebootConfirm.target] : null;
  return {
    open: rebootConfirm.open && label !== null,
    tone: "primary",
    title: label ? `${label}?` : "Confirm reboot",
    summary: description
      ? `Your phone will restart into ${description} and briefly disconnect.`
      : "",
    deviceName: confirmDevice,
    confirmLabel: label ?? "Reboot",
    onConfirm: rebootConfirm.confirmReboot,
    onCancel: rebootConfirm.cancelReboot,
  };
}

export function useWorkbenchState(initialDevices: OfficialDeviceSummary[]): WorkbenchState {
  const { logs, appendLog, clearLogs, mountedRef, isRunningRef } = useWorkbenchInfra();
  const catalog = useFlasherCatalog({ initialDevices, mountedRef, isRunningRef, appendLog });
  const requested = catalog.requestedDevice;
  const isExpectedDevice = useCallback(
    (info: LiveDeviceInfo) =>
      !requested || matchConnectedOfficialDevice(requested, [requested], info) !== null,
    [requested]
  );
  const execution = useFlasherExecution({
    mountedRef, isRunningRef, appendLog, catalog,
    expectedDeviceCodename: requested?.codename ?? null, isExpectedDevice,
  });
  useOpfsActiveLock(execution.isRunning);
  const conn = useConnectedDeviceState(catalog, execution);
  const derived = useDerivedPlan({
    selectedDevice: conn.activeDevice, profile: conn.profile, liveDevice: conn.activeLive,
    isBundleBlocked: conn.bundleBlocked, mode: catalog.mode, flavor: catalog.flavor,
    selectedRelease: conn.activeBundle ? catalog.effectiveRelease : null,
    selectedCdnFile: conn.activeBundle ? catalog.activeCdnFile : null,
    localPackages: catalog.localPackages,
    cdnPartitionImages: conn.activeBundle?.cdnPartitionImages ?? EMPTY_CDN_IMAGES,
    preferDelta: catalog.preferDelta, includeFirmwareOta: catalog.includeFirmwareOta,
    wipeSuper: catalog.wipeSuper, slotOverride: catalog.slotOverride,
    failedDeltaIds: catalog.failedDeltaIds,
  });
  const { plan, confirmKey, selectionKey } = derived;
  const canConfirm =
    conn.isConnected && !conn.bundleBlocked && execution.webUsbSupported &&
    !execution.isConnecting && !execution.isRunning && plan !== null && plan.steps.length > 0 &&
    confirmKey !== null && !plan.issues.some((issue) => issue.severity === "blocker");
  const run = useRunController(canConfirm, derived, execution);
  const usbKey = conn.activeLive
    ? [conn.activeLive.mode, conn.activeLive.serial, conn.activeLive.codename,
        conn.activeLive.product].join("\u001f")
    : null;
  const canReboot =
    conn.isConnected && execution.webUsbSupported &&
    !execution.isConnecting && !execution.isRunning;
  const rebootConfirm = useRebootConfirmController({
    canReboot, usbKey, liveDevice: conn.activeLive, profile: conn.profile,
    blockedByFlashDialog: run.confirmOpen, onReboot: execution.handleReboot,
  });
  const showSteps =
    execution.isRunning || run.executedPlanKey === null || run.executedPlanKey === selectionKey;
  const baseDevice = conn.activeDevice
    ? `${conn.activeDevice.name} (${conn.activeDevice.codename})`
    : conn.activeLive?.codename.trim() || conn.activeLive?.product.trim() || "Connected device";
  const serial = conn.activeLive?.serial.trim();
  const confirmDevice = serial ? `${baseDevice} [${serial}]` : baseDevice;
  return {
    catalog, execution, logs, clearLogs, ...conn, plan, run, rebootConfirm, showSteps,
    confirmDevice,
  };
}
