// SPDX-License-Identifier: Apache-2.0
import { isAbTopology } from "./deviceProfiles";
import { evaluateOtaMatch } from "./otaMatch";
import {
  addCommonDeviceChecks, addOtaMatchIssues, addVanillaSlotSwitchWarning, createAccumulator,
  finalizeFastbootAndModeChecks, findProfileSlotPolicy, formatFastbootFlashCli,
  getMatchedLiveDevice, getNormalizedPartitionName, pushIssue, quoteShellArg,
  resolveEffectiveSlotPolicy, resolveEffectiveTopology, resolvePartitionUsbModes,
  validateLocalPackageMetadata, type FlashPlanRequest, type PlanAccumulator,
} from "./plannerChecks";
import {
  addCleanModeSteps, addFirmwareSideloadSteps, addRecoveryTransitionStep,
  buildCompleteStepDetail, remoteArtifact,
} from "./plannerCleanSteps";
import type {
  CdnFileEntry, DeviceTopologyType, FlashPlan, FlashStep, LiveDeviceInfo,
  LocalPackageSelection, OfficialDeviceSummary, PackageArtifactType,
} from "./types";

export type { FlashPlanRequest };
type RemoteArtifact = NonNullable<FlashStep["fallbackStep"]>;
type ArtifactFields = Pick<
  FlashStep, "artifactUrl" | "artifactFilename" | "artifactSize" | "artifactMd5" | "localFile">;
type IndexedPart = {
  index: number;
  part: string;
  pkg: LocalPackageSelection;
};
type IndexedPkg = {
  index: number;
  pkg: LocalPackageSelection;
};
type FastbootGroups = {
  boot: IndexedPart[];
  supers: IndexedPkg[];
  updates: IndexedPkg[];
  logical: IndexedPart[];
  hadImage: boolean;
};
type StepInput = {
  id: string;
  type: FlashStep["type"];
  title: string;
  detail: string;
  extra?: Partial<FlashStep>;
};
type SideloadStepInput = {
  id: string;
  detail: string;
  artifact: ArtifactFields;
  fallbackStep?: RemoteArtifact;
};
type FlashStepInput = {
  request: FlashPlanRequest;
  id: string;
  partition: string;
  topology: DeviceTopologyType;
  artifact: ArtifactFields;
  acc: PlanAccumulator;
};
type DestructiveInput = {
  type: "fastboot-wipe-super" | "fastboot-updatepackage";
  id: string;
  art: ArtifactFields;
  device: OfficialDeviceSummary;
};
type CdnOtaInput = {
  request: FlashPlanRequest;
  file: CdnFileEntry;
  art: RemoteArtifact;
  isAb: boolean;
  acc: PlanAccumulator;
};
type CdnPartitionInput = {
  request: FlashPlanRequest;
  file: CdnFileEntry;
  art: RemoteArtifact;
  topology: DeviceTopologyType;
  acc: PlanAccumulator;
};

const SIDELOAD_RANK: Partial<Record<PackageArtifactType, number>> = {
  "firmware-ota": 0, "full-ota": 1, "delta-ota": 1, "dev-delta-ota": 1,
};
const LOCAL_ZIP_REGEX = /(?:^|[/\\])[^/\\]+\.zip$/i;
const isRomOtaType = (type: PackageArtifactType): boolean =>
  type === "full-ota" || type === "delta-ota" || type === "dev-delta-ota";

function localArt(pkg: LocalPackageSelection): ArtifactFields {
  return { artifactFilename: pkg.file.name, artifactSize: pkg.file.size, localFile: pkg.file };
}

function pushStep(acc: PlanAccumulator, opts: StepInput): void {
  acc.steps.push({
    id: opts.id, type: opts.type, title: opts.title, detail: opts.detail, ...opts.extra,
  });
}

function addSideloadEntryStep(liveDevice: LiveDeviceInfo | null, acc: PlanAccumulator): void {
  if (liveDevice?.mode === "adb-device") {
    pushStep(acc, {
      id: "reboot-to-sideload",
      type: "reboot-device",
      title: "Reboot into ADB Sideload mode",
      detail: "Automatically reboot the device into recovery ADB Sideload mode.",
      extra: { requiredUsbMode: ["adb-device"], rebootTarget: "sideload" },
    });
    acc.cliCommands.push("adb reboot sideload");
    return;
  }
  if (liveDevice?.mode === "adb-sideload") {
    return;
  }
  pushStep(acc, {
    id: "enter-adb-sideload",
    type: "manual-checkpoint",
    title: "Enter Recovery ADB Sideload mode",
    detail: "Boot into Recovery Mode and select Apply Update -> Apply from ADB. " +
      "Do not format data for an OTA update.",
  });
  acc.cliCommands.push("adb reboot sideload");
}

function pushSideloadStep(acc: PlanAccumulator, opts: SideloadStepInput): void {
  const { id, detail, artifact, fallbackStep } = opts;
  const filename = artifact.artifactFilename ?? id;
  pushStep(acc, {
    id, type: "adb-sideload", title: `Sideload ${filename}`, detail,
    extra: {
      requiredUsbMode: ["adb-sideload"], ...artifact, ...(fallbackStep ? { fallbackStep } : {}),
    },
  });
  acc.cliCommands.push(`adb sideload ${quoteShellArg(filename)}`);
}

function pushFlashStep(opts: FlashStepInput): void {
  const { request, id, partition, topology, artifact, acc } = opts;
  const filename = artifact.artifactFilename ?? `${partition}.img`;
  const slotPolicy = resolveEffectiveSlotPolicy(
    findProfileSlotPolicy(request.profile, partition), request.slotOverride,
    isAbTopology(topology));
  acc.usesFastboot = true;
  pushStep(acc, {
    id, type: "fastboot-flash", title: `Flash ${partition} (${filename})`,
    detail: `Flash ${filename} to ${partition}.`,
    extra: {
      requiredUsbMode: resolvePartitionUsbModes(partition, topology, request.profile),
      partition, slotPolicy, ...artifact, destructive: true,
    },
  });
  acc.cliCommands.push(formatFastbootFlashCli(partition, filename, slotPolicy));
}

function pushDestructive(acc: PlanAccumulator, opts: DestructiveInput): void {
  const { type, id, art, device } = opts;
  const isWipe = type === "fastboot-wipe-super";
  const isLocal = Boolean(art.localFile);
  const name = art.artifactFilename ?? (isWipe ? "super_empty.img" : id);
  acc.usesFastboot = true;
  pushStep(acc, {
    id, type,
    title: isWipe ? (isLocal ? `Wipe super (${name})` : "Wipe super partition")
      : `Flash Fastboot package (${name})`,
    detail: isWipe
      ? `Reset super partition layout using ${isLocal ? `local ${name}` : name}.`
      : (isLocal ? "Flash partition images contained in the local Fastboot zip archive."
        : "Flash all partition images declared in android-info.txt and fastboot-info.txt."),
    extra: {
      requiredUsbMode: isWipe ? ["fastboot", "fastbootd"] : ["fastboot"],
      ...(isWipe ? { partition: "super" } : {}), ...art, destructive: true,
    },
  });
  acc.cliCommands.push(`fastboot ${isWipe ? "wipe-super" : "update"} ${quoteShellArg(name)}`);
  acc.requiresDestructiveConfirm = true;
  const action = isWipe ? `Wiping super with ${name} erases dynamic logical partitions`
    : `Flashing Fastboot update package ${name} overwrites ` +
      `${isLocal ? "partitions" : "system and boot partitions"}`;
  const summary = `${action} on ${device.name} (${device.codename}).`;
  acc.destructiveSummary = acc.destructiveSummary
    ? `${acc.destructiveSummary} ${summary}` : summary;
}

function addOtaUpdateSteps(request: FlashPlanRequest, isAb: boolean, acc: PlanAccumulator): void {
  const { device, liveDevice, selectedRelease: rel, preferDelta, includeFirmwareOta } = request;
  if (!rel) {
    pushIssue(acc, {
      id: "no-release-selected", severity: "blocker", title: "No OTA release available",
      detail: `No ${request.flavor} OTA release is available for ${device.codename}.`,
    });
    return;
  }
  const match = evaluateOtaMatch(liveDevice, rel, request.failedDeltaIds);
  addOtaMatchIssues(preferDelta, match, acc);
  const useDelta = preferDelta && match.eligibleForDelta;
  const full = remoteArtifact(match.fallbackFullUrl, match.fallbackFullFilename,
    match.fallbackFullSize, match.fallbackFullMd5);
  const art = useDelta ? remoteArtifact(match.recommendedUrl, match.recommendedFilename,
    match.recommendedSize, match.recommendedMd5) : full;
  if (!art.artifactUrl) {
    pushIssue(acc, {
      id: "ota-missing-url",
      severity: "blocker",
      title: "OTA download URL unavailable",
      detail: `Selected ${request.flavor} OTA release '${rel.filename}' ` +
        "has no valid HTTPS download URL.",
    });
    return;
  }
  addSideloadEntryStep(liveDevice, acc);
  if (includeFirmwareOta && match.hasFirmwareOta && rel.firmware_url?.trim()) {
    addFirmwareSideloadSteps(rel, acc);
  }
  const hasFullFallback = useDelta && full.artifactUrl.length > 0;
  pushStep(acc, {
    id: "download-ota-package", type: "download-artifact",
    title: `Download ${useDelta ? "Delta OTA" : "Full OTA"} (${art.artifactFilename})`,
    detail: `Download and verify the ${useDelta ? "delta" : "full"} update package.`, extra: art,
  });
  pushSideloadStep(acc, {
    id: "sideload-ota-package",
    detail: useDelta
      ? (hasFullFallback
        ? "Install the delta update over ADB Sideload. You can switch to the full update if " +
          "verification fails."
        : "Install the delta update over ADB Sideload.")
      : "Install the full update over ADB Sideload without wiping user data.",
    artifact: art, fallbackStep: hasFullFallback ? full : undefined,
  });
  addVanillaSlotSwitchWarning(request.flavor, isAb, acc);
  pushStep(acc, {
    id: "complete", type: "complete", title: "OTA update complete",
    detail: buildCompleteStepDetail(request.flavor, isAb),
  });
}

function addCdnOtaSteps(opts: CdnOtaInput): void {
  const { request, file, art, isAb, acc } = opts;
  if (file.type === "delta-ota" || file.type === "dev-delta-ota") {
    pushIssue(acc, {
      id: "cdn-delta-base-notice", severity: "warning",
      title: "Check installed build before flashing delta",
      detail: "Delta updates only apply on top of their exact base build. " +
        "If verification fails, install the full update instead.",
      recoveryAction: request.selectedRelease?.url.trim() ? "fallback-full-ota" : undefined,
    });
  }
  addSideloadEntryStep(request.liveDevice, acc);
  pushStep(acc, {
    id: "download-cdn-ota", type: "download-artifact", title: `Download ${file.name}`,
    detail: "Download and verify the selected file.", extra: art,
  });
  pushSideloadStep(acc, {
    id: "sideload-cdn-ota", detail: "Install the selected file over ADB Sideload.", artifact: art,
  });
  if (isRomOtaType(file.type)) {
    addVanillaSlotSwitchWarning(file.flavor ?? request.flavor, isAb, acc);
  }
}

function addCdnPartitionStep(opts: CdnPartitionInput): boolean {
  const { request, file, art, topology, acc } = opts;
  const part = (file.partitionName ?? "").trim().toLowerCase();
  if (!part) {
    pushIssue(acc, {
      id: "cdn-missing-partition", severity: "blocker", title: "Missing CDN target partition name",
      detail: `CDN image '${file.name}' has no target partition name and cannot be flashed safely.`,
    });
    return false;
  }
  pushStep(acc, {
    id: `download-cdn-${part}`, type: "download-artifact", title: `Download ${file.name}`,
    detail: `Download and verify ${file.name} from AxionOS CDN.`, extra: art,
  });
  if (part === "super_empty") {
    pushDestructive(acc, {
      type: "fastboot-wipe-super", id: "wipe-super-cdn", art, device: request.device,
    });
  } else {
    pushFlashStep({
      request, id: `flash-cdn-${part}`, partition: part, topology, artifact: art, acc,
    });
  }
  return true;
}

function addCdnSnapshotSteps(
  request: FlashPlanRequest, topology: DeviceTopologyType, acc: PlanAccumulator): void {
  const { device, selectedCdnFile: file } = request;
  const isAb = isAbTopology(topology);
  if (!file) {
    pushIssue(acc, {
      id: "no-cdn-file-selected", severity: "blocker", title: "No file selected",
      detail: "Choose a build, update, firmware, or image file above.",
    });
    return;
  }
  const art = remoteArtifact(file.absoluteUrl, file.name, file.size, file.checksum);
  if (!art.artifactUrl) {
    pushIssue(acc, {
      id: "cdn-missing-url", severity: "blocker", title: "CDN download URL unavailable",
      detail: `Selected CDN file '${file.name}' has no valid download URL.`,
    });
    return;
  }
  if (file.type === "partition-image") {
    if (!addCdnPartitionStep({ request, file, art, topology, acc })) {
      return;
    }
  } else if (file.type === "fastboot-updatepackage") {
    pushStep(acc, {
      id: "download-cdn-updatepackage", type: "download-artifact", title: `Download ${file.name}`,
      detail: "Download and verify the Fastboot update package zip.", extra: art,
    });
    pushDestructive(acc, {
      type: "fastboot-updatepackage", id: "fastboot-update-cdn", art, device,
    });
  } else if (Object.prototype.hasOwnProperty.call(SIDELOAD_RANK, file.type)) {
    addCdnOtaSteps({ request, file, art, isAb, acc });
  } else {
    pushIssue(acc, {
      id: "cdn-unknown-file", severity: "blocker", title: "Unsupported CDN file type",
      detail: `CDN file '${file.name}' is not a supported flashable image or OTA archive.`,
    });
    return;
  }
  pushStep(acc, {
    id: "complete", type: "complete", title: "CDN flash complete",
    detail: buildCompleteStepDetail(file.flavor ?? request.flavor, isAb, isRomOtaType(file.type)),
  });
}

function collectLocalFastbootGroups(
  request: FlashPlanRequest, topology: DeviceTopologyType, acc: PlanAccumulator): FastbootGroups {
  const g: FastbootGroups = { boot: [], supers: [], updates: [], logical: [], hadImage: false };
  for (const [index, pkg] of request.localPackages.entries()) {
    if (pkg.type === "fastboot-updatepackage") {
      g.updates.push({ index, pkg });
      continue;
    }
    if (pkg.type !== "partition-image") {
      continue;
    }
    g.hadImage = true;
    const part = getNormalizedPartitionName(pkg);
    if (!part) {
      pushIssue(acc, {
        id: `local-missing-partition-${index}`, severity: "blocker",
        title: "Missing target partition name",
        detail: `Local image '${pkg.file.name}' has no target partition name. ` +
          "Enter a valid partition name before flashing.",
      });
      continue;
    }
    if (part === "super_empty") {
      g.supers.push({ index, pkg });
    } else if (resolvePartitionUsbModes(part, topology, request.profile)[0] === "fastbootd") {
      g.logical.push({ index, part, pkg });
    } else {
      g.boot.push({ index, part, pkg });
    }
  }
  return g;
}

function addLocalFastboot(
  request: FlashPlanRequest, topology: DeviceTopologyType,
  fastbootSupported: boolean, acc: PlanAccumulator): boolean {
  const { device } = request;
  const { boot, supers, updates, logical, hadImage } = collectLocalFastbootGroups(
    request, topology, acc);
  if (!fastbootSupported) {
    if (hadImage || updates.length > 0) {
      acc.usesFastboot = true;
    }
    return false;
  }
  for (const { index, part, pkg } of boot) {
    pushFlashStep({
      request, id: `local-flash-${part}-${index}`, partition: part, topology,
      artifact: localArt(pkg), acc,
    });
  }
  for (const { index, pkg } of supers) {
    pushDestructive(acc, {
      type: "fastboot-wipe-super", id: `local-wipe-super-${index}`, art: localArt(pkg), device,
    });
  }
  for (const { index, pkg } of updates) {
    pushDestructive(acc, {
      type: "fastboot-updatepackage", id: `local-updatepackage-${index}`, art: localArt(pkg),
      device,
    });
  }
  for (const { index, part, pkg } of logical) {
    pushFlashStep({
      request, id: `local-flash-${part}-${index}`, partition: part, topology,
      artifact: localArt(pkg), acc,
    });
  }
  return boot.length + supers.length + updates.length + logical.length > 0;
}

function collectLocalSideloads(
  localPackages: LocalPackageSelection[], acc: PlanAccumulator): LocalPackageSelection[] {
  const sideload: LocalPackageSelection[] = [];
  for (const [index, pkg] of localPackages.entries()) {
    if (pkg.type === "partition-image" || pkg.type === "fastboot-updatepackage") {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(SIDELOAD_RANK, pkg.type) ||
      (pkg.type === "unknown" && LOCAL_ZIP_REGEX.test(pkg.file.name.trim()))) {
      sideload.push(pkg);
      continue;
    }
    pushIssue(acc, {
      id: `local-unknown-file-${index}`, severity: "blocker", title: "Unsupported local file type",
      detail: `Local file '${pkg.file.name}' is not a supported flashable image or .zip archive.`,
    });
  }
  return sideload.sort((l, r) => (SIDELOAD_RANK[l.type] ?? 2) - (SIDELOAD_RANK[r.type] ?? 2));
}

function addLocalPackageSteps(
  request: FlashPlanRequest, topology: DeviceTopologyType, acc: PlanAccumulator): void {
  const { profile, localPackages } = request;
  if (localPackages.length === 0) {
    pushIssue(acc, {
      id: "no-local-packages", severity: "blocker", title: "No local files selected",
      detail: "Add one or more .zip or .img files above to continue.",
    });
    return;
  }
  for (const [index, pkg] of localPackages.entries()) {
    validateLocalPackageMetadata(pkg, index, request, acc);
  }
  const fastbootSupported = profile.supportsFastboot && topology !== "samsung-recovery-only";
  const hasFastboot = addLocalFastboot(request, topology, fastbootSupported, acc);
  const sideload = collectLocalSideloads(localPackages, acc);
  if (sideload.length > 0) {
    if (hasFastboot) {
      addRecoveryTransitionStep(profile, acc);
      pushStep(acc, {
        id: "local-enter-sideload", type: "manual-checkpoint",
        title: "Start ADB Sideload in Recovery",
        detail: "In Recovery Mode, perform Format Data if clean flashing, " +
          "then open Apply Update -> Apply from ADB.",
      });
    } else {
      addSideloadEntryStep(request.liveDevice, acc);
    }
    for (const [index, pkg] of sideload.entries()) {
      pushSideloadStep(acc, {
        id: `local-sideload-${index}`,
        detail: "Install the local .zip file over ADB Sideload.", artifact: localArt(pkg),
      });
    }
  }
  if (hasFastboot || sideload.length > 0) {
    const hasRomOta = sideload.some((pkg) => isRomOtaType(pkg.type) || pkg.type === "unknown");
    pushStep(acc, {
      id: "complete", type: "complete", title: "Local package flash complete",
      detail: buildCompleteStepDetail(request.flavor, isAbTopology(topology), hasRomOta),
    });
  }
}

export function buildFlashPlan(request: FlashPlanRequest): FlashPlan {
  const matchedLive = getMatchedLiveDevice(request.liveDevice, request.device.codename);
  const scopedRequest = matchedLive === request.liveDevice
    ? request : { ...request, liveDevice: matchedLive };
  const topology = resolveEffectiveTopology(request.profile, matchedLive);
  const isAb = isAbTopology(topology);
  const acc = createAccumulator();
  addCommonDeviceChecks(request, acc);
  if (request.mode === "clean") {
    addCleanModeSteps(scopedRequest, isAb, acc);
  } else if (request.mode === "ota-update") {
    addOtaUpdateSteps(scopedRequest, isAb, acc);
  } else if (request.mode === "cdn-snapshot") {
    addCdnSnapshotSteps(scopedRequest, topology, acc);
  } else {
    addLocalPackageSteps(scopedRequest, topology, acc);
  }
  finalizeFastbootAndModeChecks(scopedRequest, acc);
  return {
    deviceCodename: request.device.codename, mode: request.mode, topology,
    issues: acc.issues, steps: acc.steps, cliCommands: acc.cliCommands,
    requiresDestructiveConfirm: acc.requiresDestructiveConfirm,
    destructiveSummary: acc.destructiveSummary,
  };
}
