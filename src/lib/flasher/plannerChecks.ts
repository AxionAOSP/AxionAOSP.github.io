// SPDX-License-Identifier: Apache-2.0
import { isAdbMode, isAxionBuildProps } from "./adbProps";
import { hasShortSlotSuffix } from "./fastbootProtocol";
import type {
  BuildFlavor, CdnFileEntry, DeviceFlashProfile, DeviceTopologyType, FlashMode, FlashStep,
  LiveDeviceInfo, LocalPackageSelection, OfficialDeviceSummary, OtaMatchEvaluation,
  OtaReleaseEntry, PreFlightIssue, SlotFlashPolicy, UsbConnectionMode,
  ZipOtaMetadata,
} from "./types";

export interface FlashPlanRequest {
  device: OfficialDeviceSummary;
  profile: DeviceFlashProfile;
  liveDevice: LiveDeviceInfo | null;
  mode: FlashMode;
  flavor: BuildFlavor;
  selectedRelease: OtaReleaseEntry | null;
  selectedCdnFile: CdnFileEntry | null;
  localPackages: LocalPackageSelection[];
  cdnPartitionImages: Record<string, CdnFileEntry>;
  preferDelta: boolean;
  includeFirmwareOta: boolean;
  wipeSuper: boolean;
  slotOverride: SlotFlashPolicy | "auto";
  failedDeltaIds?: ReadonlySet<string>;
}

export interface PlanAccumulator {
  issues: PreFlightIssue[];
  issueIds: Set<string>;
  steps: FlashStep[];
  cliCommands: string[];
  usesFastboot: boolean;
  requiresDestructiveConfirm: boolean;
  destructiveSummary: string | null;
}

const DUAL_SLOT_SUFFIX_LENGTH = 3;
const HAS_OWN = Object.prototype.hasOwnProperty;
const PARTITION_SLOT_SUFFIX_REGEX = /_(a|b|ab)$/i;
const SHELL_SAFE_ARG_REGEX = /^[A-Za-z0-9._/:+=,@%-]+$/;
const SLOT_CLI_FLAGS: Partial<Record<SlotFlashPolicy, string>> = {
  all: "--slot=all ", a: "--slot=a ", b: "--slot=b ",
};
const LOGICAL_PARTITIONS: ReadonlySet<string> = new Set([
  "system", "system_other", "system_ext", "system_dlkm",
  "product", "vendor", "vendor_dlkm", "odm", "odm_dlkm",
]);
const DYNAMIC_TOPOLOGY_MAP: Partial<Record<DeviceTopologyType, boolean>> = {
  "ab-vab": true, "ab-dynamic": true, "a-only-dynamic": true,
  "ab-legacy": false, "a-only-legacy": false,
};

function hasExplicitSlotSuffix(basePartition: string): boolean {
  return (basePartition.length > DUAL_SLOT_SUFFIX_LENGTH && basePartition.endsWith("_ab")) ||
    hasShortSlotSuffix(basePartition);
}

export function getMatchedLiveDevice(
  liveDevice: LiveDeviceInfo | null, targetCodename: string
): LiveDeviceInfo | null {
  if (!liveDevice) {
    return null;
  }
  const code = liveDevice.codename.trim().toLowerCase();
  const prod = liveDevice.product.trim().toLowerCase();
  const target = targetCodename.trim().toLowerCase();
  if ((!code && !prod) || (target.length > 0 && (code === target || prod === target))) {
    return liveDevice;
  }
  return null;
}

export function quoteShellArg(arg: string): string {
  return SHELL_SAFE_ARG_REGEX.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
}

export function isDynamicTopology(
  topology: DeviceTopologyType, profile: DeviceFlashProfile
): boolean {
  return DYNAMIC_TOPOLOGY_MAP[topology] ?? profile.supportsDynamicPartitions;
}

export function resolvePartitionUsbModes(
  partition: string, topology: DeviceTopologyType, profile: DeviceFlashProfile
): UsbConnectionMode[] {
  const base = partition.trim().toLowerCase().replace(PARTITION_SLOT_SUFFIX_REGEX, "");
  return isDynamicTopology(topology, profile) && LOGICAL_PARTITIONS.has(base)
    ? ["fastbootd"] : ["fastboot"];
}

export function getNormalizedPartitionName(pkg: LocalPackageSelection): string {
  return pkg.partitionName?.trim().toLowerCase() ?? "";
}

export function findLocalPartitionPackage(
  localPackages: LocalPackageSelection[], partition: string, expectedFilename?: string
): LocalPackageSelection | undefined {
  const target = partition.trim().toLowerCase();
  const targetFile = expectedFilename?.trim().toLowerCase();
  return localPackages.find((pkg) => {
    if (pkg.type !== "partition-image") {
      return false;
    }
    const normalized = getNormalizedPartitionName(pkg);
    if (normalized) {
      return normalized === target;
    }
    return Boolean(targetFile && pkg.file.name.trim().toLowerCase() === targetFile);
  });
}

export function findCdnPartitionImage(
  cdnImages: Record<string, CdnFileEntry>, partition: string, filename: string
): CdnFileEntry | undefined {
  const partKey = partition.trim().toLowerCase();
  const fileKey = filename.trim().toLowerCase();
  return (HAS_OWN.call(cdnImages, partition) ? cdnImages[partition] : undefined) ??
    (partKey && HAS_OWN.call(cdnImages, partKey) ? cdnImages[partKey] : undefined) ??
    Object.values(cdnImages).find((entry) =>
      Boolean(entry) && (
        (partKey.length > 0 && (entry.partitionName?.trim().toLowerCase() ?? "") === partKey) ||
        (fileKey.length > 0 && entry.name.trim().toLowerCase() === fileKey)
      ));
}

export function findProfileSlotPolicy(
  profile: DeviceFlashProfile, partition: string
): SlotFlashPolicy {
  const target = partition.trim().toLowerCase();
  const matches = target ? profile.bootstrapPartitions.filter(
    (s) => s.partition.trim().toLowerCase() === target) : [];
  const hasBoth = matches.some((s) => s.slotPolicy === "a") &&
    matches.some((s) => s.slotPolicy === "b");
  return hasBoth ? "all" : matches[0]?.slotPolicy ?? "active";
}

export function createAccumulator(): PlanAccumulator {
  return {
    issues: [], issueIds: new Set(), steps: [], cliCommands: [],
    usesFastboot: false, requiresDestructiveConfirm: false, destructiveSummary: null,
  };
}

export function pushIssue(acc: PlanAccumulator, issue: PreFlightIssue): void {
  if (acc.issueIds.has(issue.id)) {
    return;
  }
  acc.issueIds.add(issue.id);
  const { id, severity, title, detail, recoveryAction } = issue;
  acc.issues.push({
    id, severity, title, detail, ...(recoveryAction ? { recoveryAction } : {}),
  });
}

export function resolveEffectiveTopology(
  profile: DeviceFlashProfile, liveDevice: LiveDeviceInfo | null
): DeviceTopologyType {
  if (profile.topology === "samsung-recovery-only") {
    return "samsung-recovery-only";
  }
  const matched = getMatchedLiveDevice(liveDevice, profile.codename);
  return matched && matched.detectedTopology !== "unknown"
    ? matched.detectedTopology : profile.topology;
}

export function resolveEffectiveSlotPolicy(
  basePolicy: SlotFlashPolicy, slotOverride: SlotFlashPolicy | "auto", isAb: boolean
): SlotFlashPolicy {
  if (!isAb) {
    return "none";
  }
  if (slotOverride !== "auto") {
    return slotOverride;
  }
  return basePolicy === "none" ? "active" : basePolicy;
}

export function formatFastbootFlashCli(
  partition: string, filename: string, slotPolicy: SlotFlashPolicy
): string {
  const cleanPart = partition.trim();
  const colonIndex = cleanPart.indexOf(":");
  const basePartition = colonIndex >= 0 ? cleanPart.slice(0, colonIndex) : cleanPart;
  const qualifier = colonIndex >= 0 ? cleanPart.slice(colonIndex) : "";
  const safeFile = quoteShellArg(filename);
  if (hasExplicitSlotSuffix(basePartition)) {
    return `fastboot flash ${quoteShellArg(cleanPart)} ${safeFile}`;
  }
  if (slotPolicy === "ab-suffix") {
    return `fastboot flash ${quoteShellArg(`${basePartition}_ab${qualifier}`)} ${safeFile}`;
  }
  const flag = SLOT_CLI_FLAGS[slotPolicy] ?? "";
  return `fastboot flash ${flag}${quoteShellArg(cleanPart)} ${safeFile}`;
}

export function addCommonDeviceChecks(request: FlashPlanRequest, acc: PlanAccumulator): void {
  const { device, profile, liveDevice } = request;
  if (liveDevice) {
    const targetCodename = device.codename.trim();
    const matchedLive = getMatchedLiveDevice(liveDevice, targetCodename);
    if (!matchedLive) {
      const reported = liveDevice.codename.trim() || liveDevice.product.trim();
      pushIssue(acc, {
        id: "codename-mismatch", severity: "blocker", title: "Connected device mismatch",
        detail: `Connected device reports '${reported}', which does not match selected ` +
          `target '${targetCodename}'. Select the matching device before flashing.`,
      });
    } else {
      const snapRaw = matchedLive.snapshotUpdateStatus?.trim() ?? "";
      const snap = snapRaw.toLowerCase();
      if (snap === "snapshotted" || snap === "merging") {
        pushIssue(acc, {
          id: "snapshot-active", severity: "blocker", title: "Pending system update on phone",
          detail: `Your phone has an unfinished update (${snapRaw}). ` +
            "Cancel the pending update or wait for it to finish before flashing.",
          recoveryAction: "cancel-snapshot",
        });
      } else if (snap.length > 0 && snap !== "none") {
        pushIssue(acc, {
          id: "snapshot-status-unverified", severity: "warning",
          title: "Check pending system update state",
          detail: `Your phone reports update state (${snapRaw}). ` +
            "Make sure any pending system update has finished before flashing.",
        });
      }
    }
  }
  for (const note of profile.notes) {
    const sev = note.severity === "info" ? "info" : "warning";
    pushIssue(acc, { id: `device-note-${note.id}`, severity: sev, title: note.title, detail: note.detail });
  }
}

export function addVanillaSlotSwitchWarning(
  flavor: BuildFlavor, isAb: boolean, acc: PlanAccumulator
): void {
  if (flavor !== "VANILLA" || !isAb) {
    return;
  }
  pushIssue(acc, {
    id: "vanilla-ab-slot-switch", severity: "warning",
    title: "Reboot recovery before sideloading GApps",
    detail: "On A/B devices running VANILLA builds, reboot back into recovery after sideloading " +
      "the ROM so the active slot switches before installing GApps or add-ons.",
  });
}

export function addOtaMatchIssues(
  preferDelta: boolean, match: OtaMatchEvaluation, acc: PlanAccumulator
): void {
  if (preferDelta && match.deltaAvailable && !match.eligibleForDelta) {
    const action = match.fallbackFullUrl.trim() ? "fallback-full-ota" : undefined;
    const reason = match.deltaReason.trim();
    const suffix = action ? "Full OTA will be used instead."
      : "No full OTA fallback is available for this release.";
    pushIssue(acc, {
      id: "delta-incremental-mismatch", severity: "warning",
      title: "Delta update cannot be applied",
      detail: reason ? `${reason} ${suffix}` : suffix, recoveryAction: action,
    });
  }
  if (match.isMajorUpgrade) {
    pushIssue(acc, {
      id: "major-upgrade-clean-flash", severity: "warning", title: "Major version upgrade detected",
      detail: "Updating across major AxionOS versions without wiping data (such as 1.x to 2.x) " +
        "is not supported. Back up your data and use Clean Install.",
    });
  }
  if (match.isFlavorMismatch) {
    pushIssue(acc, {
      id: "flavor-mismatch", severity: "warning", title: "Installed ROM flavor mismatch",
      detail: "Switching between GMS and VANILLA builds requires a Clean Flash with Format Data.",
    });
  }
  if (match.isNewerThanInstalled === false) {
    pushIssue(acc, {
      id: "not-newer-build", severity: "warning",
      title: "Selected release is not newer than installed build",
      detail: "Downgrading over an existing installation can fail verification or require a Clean Flash.",
    });
  }
}

function collectAllowedArchiveDevices(metadata: ZipOtaMetadata): Set<string> {
  const { board, product } = metadata.androidInfoRequirements;
  const allowed = new Set<string>();
  for (const list of [metadata.preDevice, board, product]) {
    for (const item of list ?? []) {
      const cleaned = item.trim().toLowerCase();
      if (cleaned) {
        allowed.add(cleaned);
      }
    }
  }
  return allowed;
}

export function validateLocalPackageMetadata(
  pkg: LocalPackageSelection, index: number, request: FlashPlanRequest, acc: PlanAccumulator
): void {
  const metadata = pkg.metadata;
  if (!metadata) {
    return;
  }
  const targetCodename = request.device.codename.trim();
  const matchedLive = getMatchedLiveDevice(request.liveDevice, targetCodename);
  const liveCode = matchedLive?.codename.trim().toLowerCase() ?? "";
  const liveProd = matchedLive?.product.trim().toLowerCase() ?? "";
  const allowedTargets = collectAllowedArchiveDevices(metadata);
  const matched = allowedTargets.has(targetCodename.toLowerCase()) ||
    allowedTargets.has(liveCode) || allowedTargets.has(liveProd);
  if (allowedTargets.size > 0 && !matched) {
    const expected = Array.from(allowedTargets).join(" | ");
    pushIssue(acc, {
      id: `local-device-mismatch-${index}`, severity: "blocker",
      title: `Package '${pkg.file.name}' targets a different device`,
      detail: `Archive requires device '${expected}', which does not match '${targetCodename}'.`,
    });
  }
  const isDelta = pkg.type === "delta-ota" || pkg.type === "dev-delta-ota";
  const requiredBase = metadata.preBuildIncremental?.trim() ?? "";
  if (!isDelta || !requiredBase) {
    return;
  }
  const action = request.selectedRelease?.url.trim() ? "fallback-full-ota" : undefined;
  const installed = matchedLive?.installedIncremental?.trim() ?? "";
  if (installed && installed !== requiredBase) {
    pushIssue(acc, {
      id: `local-delta-mismatch-${index}`, severity: "blocker",
      title: `Delta '${pkg.file.name}' does not match installed build`,
      detail: `Installed incremental (${installed}) does not match package base (${requiredBase}). ` +
        "Use a full OTA package instead.", recoveryAction: action,
    });
  } else if (!installed) {
    pushIssue(acc, {
      id: `local-delta-unverified-${index}`, severity: "warning",
      title: `Check installed build for '${pkg.file.name}'`,
      detail: `This delta requires installed build '${requiredBase}'. ` +
        "Connect in ADB mode to verify before installing.", recoveryAction: action,
    });
  }
}

function addUsbModeHint(
  profile: DeviceFlashProfile, liveDevice: LiveDeviceInfo | null,
  acc: PlanAccumulator, supportsFastboot: boolean
): void {
  if (!liveDevice) {
    return;
  }
  const firstStep = acc.steps.find((s) => s.requiredUsbMode && s.requiredUsbMode.length > 0);
  if (!firstStep?.requiredUsbMode || firstStep.requiredUsbMode.includes(liveDevice.mode)) {
    return;
  }
  const modes = firstStep.requiredUsbMode;
  const needsFastboot = modes.some((m) => m === "fastboot" || m === "fastbootd");
  const needsRecovery = modes.some((m) => m === "adb-recovery" || m === "adb-sideload");
  const inAdb = liveDevice.mode === "adb-device" || liveDevice.mode === "adb-recovery";
  const inFastboot = liveDevice.mode === "fastboot" || liveDevice.mode === "fastbootd";
  if (needsFastboot && inAdb && supportsFastboot) {
    pushIssue(acc, {
      id: "mode-switch-bootloader", severity: "info",
      title: "Reboot into Bootloader Fastboot mode",
      detail: "The device is currently in ADB mode while the first flashing step requires Fastboot.",
      recoveryAction: "reboot-bootloader",
    });
  } else if (needsRecovery && !needsFastboot && inFastboot &&
    profile.recoveryEntry === "fastboot-reboot-recovery") {
    pushIssue(acc, {
      id: "mode-switch-recovery", severity: "info", title: "Reboot into Recovery Mode",
      detail: "The device is currently in Fastboot mode while these steps install over " +
        "Recovery ADB Sideload.", recoveryAction: "reboot-recovery",
    });
  }
}

function isRunningAxionInAdb(live: LiveDeviceInfo): boolean {
  if (!isAdbMode(live.mode)) {
    return false;
  }
  if (isAxionBuildProps(live.rawProperties)) {
    return true;
  }
  return [live.installedVersion, live.installedDisplayVersion, live.installedReleaseType]
    .some((value) => Boolean(value?.trim()));
}

export function finalizeFastbootAndModeChecks(
  request: FlashPlanRequest, acc: PlanAccumulator
): void {
  const { device, profile, liveDevice, mode } = request;
  const matchedLive = getMatchedLiveDevice(liveDevice, device.codename);
  const supportsFastboot = profile.supportsFastboot &&
    resolveEffectiveTopology(profile, liveDevice) !== "samsung-recovery-only";
  if (!supportsFastboot && (acc.usesFastboot || mode === "clean")) {
    pushIssue(acc, {
      id: "fastboot-unsupported", severity: "blocker",
      title: "Fastboot mode is not supported on this device",
      detail: `${profile.codename} does not expose standard Fastboot over USB. Install custom ` +
        "recovery externally via Odin or Heimdall, then flash OTA packages via ADB Sideload.",
    });
  }
  if (supportsFastboot && acc.usesFastboot && matchedLive &&
    matchedLive.bootloaderUnlocked === false && !isRunningAxionInAdb(matchedLive)) {
    pushIssue(acc, {
      id: "bootloader-locked", severity: "blocker", title: "Bootloader is locked",
      detail: "Unlock the device bootloader before flashing partition images or update packages " +
        "via Fastboot.",
    });
  }
  addUsbModeHint(profile, matchedLive, acc, supportsFastboot);
}
