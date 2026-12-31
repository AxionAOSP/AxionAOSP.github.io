// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getDeviceFlashProfile } from "./deviceProfiles";
import { createAccumulator, type FlashPlanRequest, type PlanAccumulator } from "./plannerChecks";
import {
  addCleanModeSteps, addFirmwareSideloadSteps, addRecoveryTransitionStep,
  buildCompleteStepDetail,
} from "./plannerCleanSteps";
import type {
  CdnFileEntry, DeviceTopologyType, LiveDeviceInfo, LocalPackageSelection, OtaReleaseEntry,
  UsbConnectionMode,
} from "./types";

const live = (
  codename: string, mode: UsbConnectionMode = "adb-device",
  detectedTopology: DeviceTopologyType = "ab-vab"
): LiveDeviceInfo => ({
  mode, serial: "SERIAL001", product: codename, codename, bootloaderUnlocked: true, secure: false,
  maxDownloadSize: 268435456, slotCount: 2, currentSlot: "a", isUserspace: false,
  hasDynamicPartitions: true, isVirtualAb: true, snapshotUpdateStatus: "none",
  superPartitionName: "super", installedVersion: "2.8", installedDisplayVersion: "AxionOS 2.8 GMS",
  installedFlavor: "GMS", installedReleaseType: "OFFICIAL",
  installedIncremental: "eng.axion.20260917", installedBuildDateUtc: 1789600000,
  detectedTopology, rawProperties: {},
});

const makeRelease = (extra: Partial<OtaReleaseEntry> = {}): OtaReleaseEntry => ({
  datetime: 1795600000, filename: "axion-2.9.zip", id: "4c55c36b8d6513547a934ccb9fcda0a7",
  romtype: "OFFICIAL", size: 2246807571, url: "https://cdn.axionos.org/cheetah/axion-2.9.zip",
  version: "2.9", ...extra,
});

function cdn(...partitions: string[]): Record<string, CdnFileEntry> {
  const images: Record<string, CdnFileEntry> = {};
  for (const partitionName of partitions) {
    images[partitionName] = {
      name: `${partitionName}.img`, size: 67108864, checksum: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      downloads: 12, date: "2026-11-26T09:21:52.326Z", url: `/images/${partitionName}.img`,
      absoluteUrl: `https://cdn.axionos.org/images/${partitionName}.img`,
      type: "partition-image", partitionName,
    };
  }
  return images;
}

const localPart = (partitionName: string, filename: string): LocalPackageSelection => ({
  file: new File(["image-data"], filename), type: "partition-image", partitionName,
});

const collect = (fn: (acc: PlanAccumulator) => void): PlanAccumulator => {
  const acc = createAccumulator();
  fn(acc);
  return acc;
};

const runClean = (
  codename: string, isAb: boolean, overrides: Partial<FlashPlanRequest> = {}
): PlanAccumulator => collect((acc) => addCleanModeSteps({
  device: { codename, name: codename, brand: "TestBrand", status: "active", maintainer_ids: ["m"] },
  profile: getDeviceFlashProfile(codename), liveDevice: null, mode: "clean", flavor: "GMS",
  selectedRelease: makeRelease(), selectedCdnFile: null, localPackages: [], cdnPartitionImages: {},
  preferDelta: false, includeFirmwareOta: false, wipeSuper: false, slotOverride: "auto",
  ...overrides,
}, isAb, acc));

const stepById = (p: PlanAccumulator, id: string) => p.steps.find((s) => s.id === id);
const issueById = (p: PlanAccumulator, id: string) => p.issues.find((i) => i.id === id);
const hasCmd = (p: PlanAccumulator, cmd: string) => p.cliCommands.includes(cmd);
const formatDetail = (p: PlanAccumulator) => stepById(p, "format-data-and-sideload")?.detail ?? "";

describe("plannerCleanSteps", () => {
  it("plans A/B VAB clean flash with bootstrap images, reboot recovery, and sideload", () => {
    const plan = runClean("bangkk", true, {
      flavor: "VANILLA", includeFirmwareOta: true,
      selectedRelease: makeRelease({ firmware_url: "https://cdn.axionos.org/bangkk/fw-full.zip",
        firmware_filename: "fw-full.zip" }),
      cdnPartitionImages: cdn("boot", "vendor_boot", "dtbo"),
    });
    assert.equal(plan.usesFastboot, true);
    assert.equal(plan.requiresDestructiveConfirm, true);
    assert.deepEqual(plan.steps.map((s) => s.id), [
      "download-img-boot", "flash-boot", "download-img-vendor_boot", "flash-vendor_boot",
      "download-img-dtbo", "flash-dtbo", "reboot-to-recovery", "format-data-and-sideload",
      "download-firmware-ota", "sideload-firmware-ota", "download-rom-full", "sideload-rom-full",
      "complete"]);
    assert.equal(stepById(plan, "flash-boot")?.slotPolicy, "active");
    assert.equal(stepById(plan, "flash-boot")?.detail, "Flash boot.img to boot.");
    assert.deepEqual(stepById(plan, "reboot-to-recovery")?.requiredUsbMode,
      ["fastboot", "fastbootd"]);
    assert.ok(hasCmd(plan, "fastboot reboot recovery"));
    assert.ok(hasCmd(plan, "adb sideload fw-full.zip"));
    assert.equal(stepById(plan, "sideload-firmware-ota")?.detail,
      "Install the firmware update over ADB Sideload before the ROM.");
    assert.match(stepById(plan, "sideload-rom-full")?.detail ?? "",
      /Stopping near 47% or 94% with Total xfer: 1\.00x is normal/);
    assert.equal(issueById(plan, "vanilla-ab-slot-switch")?.severity, "warning");
    assert.match(buildCompleteStepDetail("VANILLA", true), /switch slots/i);
  });

  it("applies --slot=all, Xiaomi _ab suffix policies, and explicit slot overrides", () => {
    const galaxian = runClean("Galaxian", true, { cdnPartitionImages: cdn("vendor_boot") });
    const nabu = runClean("nabu", true, { cdnPartitionImages: cdn("boot", "dtbo", "vendor_boot") });
    const forcedB = runClean("Galaxian", true,
      { slotOverride: "b", cdnPartitionImages: cdn("vendor_boot") });
    assert.equal(stepById(galaxian, "flash-vendor_boot")?.slotPolicy, "all");
    assert.ok(hasCmd(galaxian, "fastboot flash --slot=all vendor_boot vendor_boot.img"));
    assert.equal(stepById(nabu, "flash-boot")?.slotPolicy, "ab-suffix");
    assert.ok(hasCmd(nabu, "fastboot flash boot_ab boot.img"));
    assert.ok(hasCmd(nabu, "fastboot flash dtbo_ab dtbo.img"));
    assert.ok(hasCmd(nabu, "fastboot flash vendor_boot_ab vendor_boot.img"));
    assert.equal(stepById(forcedB, "flash-vendor_boot")?.slotPolicy, "b");
    assert.ok(hasCmd(forcedB, "fastboot flash --slot=b vendor_boot vendor_boot.img"));
  });

  it("emits wipe-super steps, missing super_empty warning, and mumba guidance", () => {
    const runWipe = (...imgs: string[]) => runClean("Galaxian", true,
      { wipeSuper: true, cdnPartitionImages: cdn(...imgs) });
    const withSuper = runWipe("vendor_boot", "super_empty");
    const missingSuper = runWipe("vendor_boot");
    const mumba = runClean("mumba", true, { cdnPartitionImages: cdn("recovery", "vendor_boot") });
    assert.ok(stepById(withSuper, "download-img-super_empty"));
    assert.equal(stepById(withSuper, "wipe-super")?.partition, "super");
    assert.ok(hasCmd(withSuper, "fastboot wipe-super super_empty.img"));
    assert.match(withSuper.destructiveSummary ?? "",
      /Clean install erases user data and the super partition/);
    assert.equal(issueById(missingSuper, "missing-cdn-super-empty")?.severity, "warning");
    assert.equal(issueById(missingSuper, "missing-cdn-super-empty")?.title,
      "super_empty.img is not hosted here");
    assert.doesNotMatch(missingSuper.destructiveSummary ?? "", /super partition/);
    assert.match(formatDetail(mumba), /copy-partitions-20220613-signed\.zip/);
  });

  it("handles manual-keys and fastboot-reboot-keys recovery transitions", () => {
    const manual = collect((a) => addRecoveryTransitionStep(getDeviceFlashProfile("cheetah"), a));
    const reboot = collect((a) => addRecoveryTransitionStep(getDeviceFlashProfile("rodin"), a));
    assert.equal(manual.steps[0]?.id, "manual-enter-recovery");
    assert.equal(manual.cliCommands.length, 0);
    assert.equal(reboot.steps[0]?.id, "manual-reboot-recovery-keys");
    assert.deepEqual(reboot.cliCommands, ["fastboot reboot"]);
  });

  it("plans A-only dynamic recovery flash and skips wipe-super on A-only legacy", () => {
    const dynamic = runClean("miatoll", false,
      { slotOverride: "all", cdnPartitionImages: cdn("recovery") });
    const legacy = runClean("lavender", false,
      { flavor: "VANILLA", wipeSuper: true, cdnPartitionImages: cdn("super_empty") });
    assert.equal(stepById(dynamic, "flash-recovery")?.slotPolicy, "none");
    assert.ok(hasCmd(dynamic, "fastboot flash recovery recovery.img"));
    assert.ok(stepById(dynamic, "reboot-to-recovery"));
    assert.equal(legacy.usesFastboot, false);
    assert.equal(stepById(legacy, "wipe-super"), undefined);
    assert.equal(issueById(legacy, "missing-cdn-super-empty"), undefined);
    assert.equal(stepById(legacy, "complete")?.detail, buildCompleteStepDetail("VANILLA", false));
    assert.match(formatDetail(runClean("RM6785", false)), /F2FS/);
  });

  it("skips fastboot cleanly on static and live-detected samsung-recovery-only devices", () => {
    const staticSamsung = runClean("a52sxq", false, { wipeSuper: true });
    const liveSamsung = runClean("bangkk", false, {
      wipeSuper: true, cdnPartitionImages: cdn("boot", "vendor_boot", "dtbo"),
      liveDevice: live("bangkk", "adb-device", "samsung-recovery-only"),
    });
    const mismatched = runClean("cheetah", true, {
      cdnPartitionImages: cdn("vendor_boot"),
      liveDevice: live("a52sxq", "adb-device", "samsung-recovery-only"),
    });
    assert.equal(staticSamsung.usesFastboot, false);
    assert.ok(!staticSamsung.cliCommands.some((c) => c.startsWith("fastboot")));
    assert.match(formatDetail(staticSamsung), /Format Data twice/);
    assert.equal(liveSamsung.usesFastboot, false);
    assert.equal(stepById(liveSamsung, "flash-boot"), undefined);
    assert.match(formatDetail(liveSamsung), /Format Data twice/);
    assert.equal(mismatched.usesFastboot, true);
  });

  it("prefers local overrides over CDN entries and handles versioned CDN super_empty names", () => {
    const missing = runClean("cheetah", true, { selectedRelease: null });
    const localVb = localPart("vendor_boot", "vendor_boot.img");
    const localSuper = localPart("super_empty", "super_empty (1).img");
    const overridden = runClean("Galaxian", true, {
      wipeSuper: true, includeFirmwareOta: true,
      selectedRelease: makeRelease({
        firmware_url: "https://cdn.axionos.org/fw-delta.zip", firmware_is_delta: true,
      }),
      cdnPartitionImages: cdn("vendor_boot", "super_empty"),
      localPackages: [localVb, localSuper],
    });
    const versionedSuper = runClean("Galaxian", true, {
      wipeSuper: true,
      cdnPartitionImages: { Super_Empty: { ...cdn("super_empty").super_empty,
        name: "super_empty-2.9.img" } },
    });
    const fw = collect((a) => addFirmwareSideloadSteps(
      makeRelease({ firmware_url: "https://cdn.axionos.org/cheetah/fw.zip" }), a));
    const missBoot = issueById(missing, "missing-cdn-bootstrap-images");
    const missRel = issueById(missing, "no-release-selected");
    assert.deepEqual([missBoot?.severity, missBoot?.title],
      ["warning", "Recovery image not included"]);
    assert.deepEqual([missRel?.severity, missRel?.title], ["blocker", "No build selected"]);
    assert.equal(missing.usesFastboot, false);
    assert.equal(issueById(overridden, "missing-cdn-bootstrap-images"), undefined);
    assert.equal(issueById(overridden, "missing-cdn-super-empty"), undefined);
    assert.equal(stepById(overridden, "flash-vendor_boot")?.localFile, localVb.file);
    assert.equal(stepById(overridden, "wipe-super")?.localFile, localSuper.file);
    assert.ok(!overridden.steps.some((s) => s.id.startsWith("download-img-")));
    assert.ok(hasCmd(overridden, "fastboot wipe-super 'super_empty (1).img'"));
    assert.equal(stepById(versionedSuper, "download-img-super_empty")?.detail,
      "Download and verify super_empty-2.9.img.");
    assert.equal(stepById(versionedSuper, "wipe-super")?.detail,
      "Reset super partition layout using super_empty-2.9.img.");
    assert.equal(stepById(overridden, "sideload-firmware-ota"), undefined);
    assert.equal(stepById(fw, "sideload-firmware-ota")?.artifactFilename,
      "axion-2.9-firmware-ota.zip");
  });

  it("skips missing optional bootstrap images and suffixes duplicate partition step IDs", () => {
    const customProfile = {
      ...getDeviceFlashProfile("cheetah"),
      bootstrapPartitions: [
        { partition: "boot", filename: "boot.img", slotPolicy: "a" as const },
        { partition: "boot", filename: "boot.img", slotPolicy: "b" as const },
        { partition: "dtbo", filename: "dtbo.img", slotPolicy: "active" as const, optional: true },
      ],
    };
    const plan = runClean("cheetah", true,
      { profile: customProfile, cdnPartitionImages: cdn("boot") });
    assert.equal(issueById(plan, "missing-cdn-bootstrap-images"), undefined);
    assert.ok(stepById(plan, "download-img-boot"));
    assert.ok(stepById(plan, "flash-boot"));
    assert.ok(stepById(plan, "download-img-boot-2"));
    assert.ok(stepById(plan, "flash-boot-2"));
    assert.equal(stepById(plan, "flash-dtbo"), undefined);
    assert.ok(hasCmd(plan, "fastboot flash --slot=a boot boot.img"));
    assert.ok(hasCmd(plan, "fastboot flash --slot=b boot boot.img"));
    assert.ok(!plan.cliCommands.some((c) => c.includes("dtbo")));
  });

  it("normalizes MD5, drops SHA-256 digests, and skips pre-incremental delta firmware", () => {
    const sha256 = "a".repeat(64);
    const md5 = "4c55c36b8d6513547a934ccb9fcda0a7";
    const plan = runClean("cheetah", true, {
      includeFirmwareOta: true,
      selectedRelease: makeRelease({
        id: sha256, firmware_url: "https://cdn.axionos.org/cheetah/fw-delta.zip",
        firmware_pre_incremental: "eng.axion.20260917",
      }),
      cdnPartitionImages: { vendor_boot: { ...cdn("vendor_boot").vendor_boot,
        checksum: "  4C55C36B8D6513547A934CCB9FCDA0A7  " } },
    });
    const fwSha = collect((a) => addFirmwareSideloadSteps(makeRelease({
      firmware_url: "https://cdn.axionos.org/cheetah/fw.zip", firmware_id: sha256,
    }), a));
    assert.equal(stepById(plan, "download-img-vendor_boot")?.artifactMd5, md5);
    assert.equal(stepById(plan, "flash-vendor_boot")?.artifactMd5, md5);
    assert.equal(stepById(plan, "download-rom-full")?.artifactMd5, "");
    assert.equal(stepById(plan, "sideload-rom-full")?.artifactMd5, "");
    assert.equal(stepById(plan, "download-firmware-ota"), undefined);
    assert.equal(stepById(plan, "sideload-firmware-ota"), undefined);
    assert.equal(stepById(fwSha, "download-firmware-ota")?.artifactMd5, "");
    assert.equal(stepById(fwSha, "sideload-firmware-ota")?.artifactMd5, "");
  });
});
