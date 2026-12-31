// SPDX-License-Identifier: Apache-2.0
import type { Dispatch, SetStateAction } from "react";
import type {
  BuildFlavor,
  CdnFileEntry,
  DeviceReleaseBundle,
  FlashMode,
  FlashStep,
  LocalPackageSelection,
  LogEntry,
  OtaReleaseEntry,
  PreFlightRecoveryAction,
  RebootTarget,
} from "@/lib/flasher/types";

export type QuickRebootTarget = Exclude<RebootTarget, "sideload-auto-reboot">;

export interface DeltaOffer {
  step: FlashStep;
  reason: string;
}

export interface FallbackCatalogActions {
  mode: FlashMode;
  flavor: BuildFlavor;
  activeBundle: DeviceReleaseBundle | null;
  activeCdnFile: CdnFileEntry | null;
  effectiveRelease: OtaReleaseEntry | null;
  setFlavor: (flavor: BuildFlavor) => void;
  setFailedDeltaIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setPreferDelta: Dispatch<SetStateAction<boolean>>;
  setSelectedCdnFile: Dispatch<SetStateAction<CdnFileEntry | null>>;
  setMode: Dispatch<SetStateAction<FlashMode>>;
  setLocalPackages: Dispatch<SetStateAction<LocalPackageSelection[]>>;
}

export interface FallbackActionContext {
  alive: () => boolean;
  isRunning: () => boolean;
  deltaOffer: DeltaOffer | null;
  clearDeltaOffer: () => void;
  log: (level: LogEntry["level"], message: string) => void;
  catalog: FallbackCatalogActions;
  onCancelSnapshot: () => void;
  onReboot: (target: QuickRebootTarget) => void;
}

function hasMatchingOfficialRelease(
  catalog: FallbackCatalogActions,
  targetFlavor: BuildFlavor
): boolean {
  if (
    targetFlavor === catalog.flavor &&
    catalog.effectiveRelease !== null &&
    catalog.effectiveRelease.url.trim().length > 0
  ) {
    return true;
  }
  const bundle = catalog.activeBundle;
  if (!bundle) {
    return false;
  }
  const releases = targetFlavor === "GMS" ? bundle.gmsReleases : bundle.vanillaReleases;
  return releases.some((release) => release.url.trim().length > 0);
}

function applyLocalPackageFallback(ctx: FallbackActionContext): void {
  ctx.catalog.setLocalPackages((prev) =>
    prev.filter((pkg) => pkg.type !== "delta-ota" && pkg.type !== "dev-delta-ota")
  );
  if (hasMatchingOfficialRelease(ctx.catalog, ctx.catalog.flavor)) {
    ctx.catalog.setPreferDelta(false);
    ctx.catalog.setMode("ota-update");
    ctx.log("info", "Switched from local delta package to official Full OTA.");
    return;
  }
  ctx.log(
    "warn",
    "No official Full OTA release is available for the selected flavor. " +
      "Select a matching local full ROM ZIP instead."
  );
}

function applyCdnSnapshotFallback(ctx: FallbackActionContext): void {
  const targetFlavor = ctx.catalog.activeCdnFile?.flavor ?? ctx.catalog.flavor;
  const snapshots = ctx.catalog.activeBundle?.cdnSnapshots ?? [];
  const fullSnap =
    snapshots.find((file) => file.type === "full-ota" && file.flavor === targetFlavor) ??
    snapshots.find((file) => file.type === "full-ota" && !file.flavor);
  if (fullSnap) {
    ctx.catalog.setSelectedCdnFile(fullSnap);
    ctx.catalog.setPreferDelta(false);
    ctx.log("info", `Switched CDN selection to Full OTA snapshot ${fullSnap.name}.`);
    return;
  }
  if (hasMatchingOfficialRelease(ctx.catalog, targetFlavor)) {
    if (targetFlavor !== ctx.catalog.flavor) {
      ctx.catalog.setFlavor(targetFlavor);
    }
    ctx.catalog.setSelectedCdnFile(null);
    ctx.catalog.setPreferDelta(false);
    ctx.catalog.setMode("ota-update");
    ctx.log("info", "No matching Full OTA snapshot available. Switched to official Full OTA.");
    return;
  }
  ctx.log(
    "warn",
    "No matching Full OTA snapshot or release is available for the selected flavor."
  );
}

export function applyDeltaFallback(ctx: FallbackActionContext): void {
  if (!ctx.alive() || ctx.isRunning()) {
    return;
  }
  const offer = ctx.deltaOffer;
  ctx.clearDeltaOffer();
  const failedId = offer?.step.artifactMd5?.trim() ?? "";
  if (failedId.length > 0) {
    ctx.catalog.setFailedDeltaIds((prev) => new Set(prev).add(failedId));
  }
  if (ctx.catalog.mode === "local-package") {
    applyLocalPackageFallback(ctx);
    return;
  }
  if (ctx.catalog.mode === "cdn-snapshot") {
    applyCdnSnapshotFallback(ctx);
    return;
  }
  if (ctx.catalog.mode === "clean") {
    ctx.log("info", "Clean Flash already installs the full release image.");
    return;
  }
  ctx.catalog.setPreferDelta(false);
  ctx.log("info", "Switched OTA update plan from Delta OTA to Full OTA package.");
}

export function dispatchRecoveryAction(
  ctx: FallbackActionContext,
  action: PreFlightRecoveryAction,
  onFallback: () => void
): void {
  if (!ctx.alive() || ctx.isRunning()) {
    return;
  }
  switch (action) {
    case "cancel-snapshot":
      ctx.onCancelSnapshot();
      return;
    case "fallback-full-ota":
      onFallback();
      return;
    case "reboot-bootloader":
      ctx.onReboot("bootloader");
      return;
    case "reboot-recovery":
      ctx.onReboot("recovery");
      return;
    case "reboot-sideload":
      ctx.onReboot("sideload");
      return;
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}
