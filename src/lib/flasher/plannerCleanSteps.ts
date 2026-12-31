// SPDX-License-Identifier: Apache-2.0
import {
  addVanillaSlotSwitchWarning, findLocalPartitionPackage, formatFastbootFlashCli,
  isDynamicTopology, pushIssue, quoteShellArg, resolveEffectiveSlotPolicy,
  resolveEffectiveTopology, resolvePartitionUsbModes, type FlashPlanRequest, type PlanAccumulator,
} from "./plannerChecks";
import type {
  BootstrapPartitionSpec, BuildFlavor, DeviceFlashProfile, DeviceTopologyType, FlashStep,
  OfficialDeviceSummary, OtaReleaseEntry, SlotFlashPolicy, UsbConnectionMode,
} from "./types";

type RemoteArtifact = NonNullable<FlashStep["fallbackStep"]>;
type ArtifactFields = Pick<FlashStep,
  "artifactUrl" | "artifactFilename" | "artifactSize" | "artifactMd5" | "localFile">;
type NoticeStepInput = {
  type: "manual-checkpoint" | "complete";
  id: string;
  title: string;
  detail: string;
  destructive?: boolean;
};
type SideloadPackageInput = {
  idSuffix: string;
  title: string;
  downloadDetail: string;
  sideloadDetail: string;
  artifact: ArtifactFields;
};
type BootstrapFlashStepInput = {
  spec: BootstrapPartitionSpec;
  slotPolicy: SlotFlashPolicy;
  usbModes: UsbConnectionMode[];
  artifact: ArtifactFields;
  suffix: string;
};

const ZIP_EXTENSION_REGEX = /\.zip$/i;
const FASTBOOT_REBOOT_MODES: readonly UsbConnectionMode[] = ["fastboot", "fastbootd"];
const F2FS_CODENAMES: ReadonlySet<string> = new Set(["rm6785", "raphael"]);
const COPY_NOTES: ReadonlySet<string> = new Set(["mumba-copy-partitions"]);
const F2FS_NOTES: ReadonlySet<string> = new Set(["rm6785-f2fs-required", "raphael-retrofit-f2fs"]);
const SUPER_EMPTY_IMG = "super_empty.img";
const HAS_OWN = Object.prototype.hasOwnProperty;
const MD5_HEX_PATTERN = /^[0-9a-f]{32}$/;
const normalize = (value: string): string => value.trim().toLowerCase();

function normalizeMd5(value: string | undefined): string {
  const cleaned = value?.trim().toLowerCase() ?? "";
  return MD5_HEX_PATTERN.test(cleaned) ? cleaned : "";
}

export function remoteArtifact(
  url: string, filename: string, size: number, md5: string): RemoteArtifact {
  return {
    artifactUrl: url.trim(),
    artifactFilename: filename,
    artifactSize: size,
    artifactMd5: normalizeMd5(md5),
  };
}

function resolvePartitionArtifact(
  request: FlashPlanRequest, partition: string, filename: string): ArtifactFields | null {
  const local = findLocalPartitionPackage(request.localPackages, partition, filename);
  if (local) {
    return {
      artifactFilename: local.file.name,
      artifactSize: local.file.size,
      localFile: local.file,
    };
  }
  const images = request.cdnPartitionImages;
  const partKey = normalize(partition);
  const fileKey = normalize(filename);
  const cdn = (HAS_OWN.call(images, partition) ? images[partition] : undefined) ??
    (partKey && HAS_OWN.call(images, partKey) ? images[partKey] : undefined) ??
    Object.values(images).find((entry) =>
      (partKey.length > 0 && normalize(entry.partitionName ?? "") === partKey) ||
      (fileKey.length > 0 && normalize(entry.name) === fileKey));
  return cdn ? remoteArtifact(cdn.absoluteUrl, cdn.name, cdn.size, cdn.checksum) : null;
}

function pushDownloadStep(
  acc: PlanAccumulator, id: string, detail: string, artifact: ArtifactFields): void {
  acc.steps.push({
    id,
    type: "download-artifact",
    title: `Download ${artifact.artifactFilename ?? id}`,
    detail,
    ...artifact,
  });
}

function pushNoticeStep(acc: PlanAccumulator, opts: NoticeStepInput): void {
  const { type, id, title, detail, destructive = false } = opts;
  acc.steps.push({ id, type, title, detail, ...(destructive ? { destructive: true } : {}) });
}

function pushSideloadPackage(acc: PlanAccumulator, opts: SideloadPackageInput): void {
  const { idSuffix, title, downloadDetail, sideloadDetail, artifact } = opts;
  const filename = artifact.artifactFilename ?? idSuffix;
  pushDownloadStep(acc, `download-${idSuffix}`, downloadDetail, artifact);
  acc.steps.push({
    id: `sideload-${idSuffix}`,
    type: "adb-sideload",
    title,
    detail: sideloadDetail,
    requiredUsbMode: ["adb-sideload"],
    ...artifact,
  });
  acc.cliCommands.push(`adb sideload ${quoteShellArg(filename)}`);
}

export function addRecoveryTransitionStep(profile: DeviceFlashProfile, acc: PlanAccumulator): void {
  const detail = profile.recoveryEntryHint.trim() ||
    "Enter Recovery Mode using your device's hardware key combination.";
  if (profile.recoveryEntry === "fastboot-reboot-recovery") {
    acc.steps.push({
      id: "reboot-to-recovery",
      type: "reboot-device",
      title: "Reboot into Recovery Mode",
      detail,
      requiredUsbMode: [...FASTBOOT_REBOOT_MODES],
      rebootTarget: "recovery",
    });
    acc.cliCommands.push("fastboot reboot recovery");
    return;
  }
  if (profile.recoveryEntry === "fastboot-reboot-keys") {
    pushNoticeStep(acc, {
      type: "manual-checkpoint", id: "manual-reboot-recovery-keys",
      title: "Reboot and hold recovery keys", detail,
    });
    acc.cliCommands.push("fastboot reboot");
    return;
  }
  pushNoticeStep(acc, {
    type: "manual-checkpoint", id: "manual-enter-recovery",
    title: "Enter Recovery Mode using hardware keys", detail,
  });
}

export function buildCompleteStepDetail(
  flavor: BuildFlavor, isAb: boolean, isRomOta = true): string {
  if (flavor === "VANILLA" && isAb && isRomOta) {
    return "Flashing complete. If installing GApps or add-ons, reboot back into Recovery Mode " +
      "first to switch slots before sideloading them; otherwise reboot to system.";
  }
  return "Flashing complete. Select Reboot system now on your device.";
}

export function addFirmwareSideloadSteps(release: OtaReleaseEntry, acc: PlanAccumulator): void {
  const firmwareUrl = release.firmware_url?.trim() ?? "";
  if (!firmwareUrl) {
    return;
  }
  const filename = release.firmware_filename?.trim() ||
    `${release.filename.replace(ZIP_EXTENSION_REGEX, "")}-firmware-ota.zip`;
  pushSideloadPackage(acc, {
    idSuffix: "firmware-ota", title: `Sideload firmware (${filename})`,
    downloadDetail: "Download and verify the matching firmware update package.",
    sideloadDetail: "Install the firmware update over ADB Sideload before the ROM.",
    artifact: remoteArtifact(
      firmwareUrl, filename, release.firmware_size ?? 0, release.firmware_id ?? ""),
  });
}

function buildFormatDataCheckpointDetail(
  device: OfficialDeviceSummary,
  profile: DeviceFlashProfile,
  topology: DeviceTopologyType,
  fastbootSupported: boolean,
): string {
  const code = normalize(device.codename);
  const rules: ReadonlyArray<readonly [boolean, string]> = [
    [topology === "samsung-recovery-only",
      "Format Data twice on Samsung custom recovery for a clean flash."],
    [F2FS_CODENAMES.has(code) || profile.notes.some((n) => F2FS_NOTES.has(n.id)),
      "Ensure Data and Cache partitions are formatted as F2FS before continuing."],
    [code === "mumba" || profile.notes.some((n) => COPY_NOTES.has(n.id)),
      "Sideload copy-partitions-20220613-signed.zip before sideloading AxionOS to avoid " +
        "a hard-brick."],
    [profile.recoveryEntry === "recovery-only" || !fastbootSupported,
      "Boot into your pre-installed custom recovery before starting ADB Sideload."],
  ];
  return [
    "In Recovery Mode, select Factory Reset -> Format data / factory reset and confirm.",
    ...rules.filter(([matched]) => matched).map(([, text]) => text),
    "Then select Apply Update -> Apply from ADB.",
  ].join(" ");
}

function addCleanWipeSuperStep(
  request: FlashPlanRequest, dynamicSupported: boolean, acc: PlanAccumulator): boolean {
  if (!request.wipeSuper || !dynamicSupported) {
    return false;
  }
  const artifact = resolvePartitionArtifact(request, "super_empty", SUPER_EMPTY_IMG);
  if (!artifact) {
    acc.cliCommands.push(`fastboot wipe-super ${SUPER_EMPTY_IMG}`);
    pushIssue(acc, {
      id: "missing-cdn-super-empty",
      severity: "warning",
      title: "super_empty.img is not hosted here",
      detail: "Wipe super is enabled, but super_empty.img is not hosted for this device. " +
        "Add super_empty.img under Local files if coming from stock.",
    });
    return false;
  }
  const filename = artifact.artifactFilename ?? SUPER_EMPTY_IMG;
  acc.usesFastboot = true;
  acc.cliCommands.push(`fastboot wipe-super ${quoteShellArg(filename)}`);
  if (!artifact.localFile) {
    pushDownloadStep(acc, "download-img-super_empty",
      `Download and verify ${filename}.`, artifact);
  }
  acc.steps.push({
    id: "wipe-super",
    type: "fastboot-wipe-super",
    title: "Wipe super partition",
    detail: `Reset super partition layout using ${
      artifact.localFile ? `local ${filename}` : filename}.`,
    requiredUsbMode: [...FASTBOOT_REBOOT_MODES],
    partition: "super",
    ...artifact,
    destructive: true,
  });
  return true;
}

function pushBootstrapFlashStep(acc: PlanAccumulator, opts: BootstrapFlashStepInput): void {
  const { spec, slotPolicy, usbModes, artifact, suffix } = opts;
  const filename = artifact.artifactFilename ?? spec.filename;
  acc.usesFastboot = true;
  if (!artifact.localFile) {
    pushDownloadStep(acc, `download-img-${spec.partition}${suffix}`,
      `Download and verify ${filename} for partition '${spec.partition}'.`, artifact);
  }
  acc.steps.push({
    id: `flash-${spec.partition}${suffix}`,
    type: "fastboot-flash",
    title: `Flash ${spec.partition}`,
    detail: `Flash ${filename} to ${spec.partition}.`,
    requiredUsbMode: usbModes,
    partition: spec.partition,
    slotPolicy,
    ...artifact,
    destructive: true,
  });
  acc.cliCommands.push(formatFastbootFlashCli(spec.partition, filename, slotPolicy));
}

function emitCleanBootstrapPartitions(
  request: FlashPlanRequest, topology: DeviceTopologyType, isAb: boolean,
  acc: PlanAccumulator): boolean {
  const missingImages: string[] = [];
  const emittedCounts = new Map<string, number>();
  let flashedAny = false;
  for (const spec of request.profile.bootstrapPartitions) {
    const slot = resolveEffectiveSlotPolicy(spec.slotPolicy, request.slotOverride, isAb);
    const artifact = resolvePartitionArtifact(request, spec.partition, spec.filename);
    if (!artifact) {
      if (!spec.optional) {
        missingImages.push(spec.filename);
        acc.cliCommands.push(formatFastbootFlashCli(spec.partition, spec.filename, slot));
      }
      continue;
    }
    const key = normalize(spec.partition);
    const count = (emittedCounts.get(key) ?? 0) + 1;
    emittedCounts.set(key, count);
    flashedAny = true;
    pushBootstrapFlashStep(acc, {
      spec, slotPolicy: slot,
      usbModes: resolvePartitionUsbModes(spec.partition, topology, request.profile),
      artifact, suffix: count > 1 ? `-${count}` : "",
    });
  }
  if (missingImages.length > 0) {
    pushIssue(acc, {
      id: "missing-cdn-bootstrap-images", severity: "warning", title: "Recovery image not included",
      detail: `Missing image(s): ${missingImages.join(", ")}. ` +
        "Add them under Local files (or boot your existing recovery manually).",
    });
  }
  return flashedAny;
}

function addCleanRomSteps(request: FlashPlanRequest, acc: PlanAccumulator): void {
  const { device, selectedRelease: rel, includeFirmwareOta, flavor } = request;
  if (!rel) {
    pushIssue(acc, {
      id: "no-release-selected", severity: "blocker", title: "No build selected",
      detail: `No ${flavor} build was found for ${device.codename}. ` +
        "Choose another variant, Snapshots, or Local files.",
    });
    return;
  }
  const isDeltaFirmware = Boolean(rel.firmware_is_delta) ||
    Boolean(rel.firmware_pre_incremental?.trim());
  if (includeFirmwareOta && rel.firmware_url?.trim() && !isDeltaFirmware) {
    addFirmwareSideloadSteps(rel, acc);
  }
  pushSideloadPackage(acc, {
    idSuffix: "rom-full", title: `Sideload ${rel.filename}`,
    downloadDetail: "Download and verify the full AxionOS ROM package.",
    sideloadDetail: "Install the full ROM over ADB Sideload. " +
      "Stopping near 47% or 94% with Total xfer: 1.00x is normal.",
    artifact: remoteArtifact(rel.url, rel.filename, rel.size, rel.id),
  });
}

export function addCleanModeSteps(
  request: FlashPlanRequest, isAb: boolean, acc: PlanAccumulator): void {
  const { device, profile, liveDevice, flavor } = request;
  const topology = resolveEffectiveTopology(profile, liveDevice);
  const fastbootSupported = profile.supportsFastboot && topology !== "samsung-recovery-only";
  const isDynamic = isDynamicTopology(topology, profile);
  let wipedSuper = false;
  if (fastbootSupported) {
    const flashed = emitCleanBootstrapPartitions(request, topology, isAb, acc);
    wipedSuper = addCleanWipeSuperStep(request, isDynamic, acc);
    if (flashed || wipedSuper) {
      addRecoveryTransitionStep(profile, acc);
    }
  }
  pushNoticeStep(acc, {
    type: "manual-checkpoint", id: "format-data-and-sideload",
    title: "Format Data and start ADB Sideload",
    detail: buildFormatDataCheckpointDetail(device, profile, topology, fastbootSupported),
    destructive: true,
  });
  addCleanRomSteps(request, acc);
  addVanillaSlotSwitchWarning(flavor, isAb, acc);
  pushNoticeStep(acc, {
    type: "complete", id: "complete", title: "Clean flash complete",
    detail: buildCompleteStepDetail(flavor, isAb),
  });
  acc.requiresDestructiveConfirm = true;
  acc.destructiveSummary = `Clean install erases user data${
    wipedSuper ? " and the super partition" : ""} on ${device.name} (${device.codename}). ` +
    "Back up all personal data before continuing.";
}
