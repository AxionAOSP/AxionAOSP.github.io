// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getDeviceFlashProfile } from "./deviceProfiles";
import { CDN_BASE_URL, classifyCdnFile } from "./otaMatch";
import { buildFlashPlan, type FlashPlanRequest } from "./planner";
import type {
  CdnFileEntry, FlashMode, FlashPlan, LiveDeviceInfo, LocalPackageSelection,
  OtaReleaseEntry, UsbConnectionMode,
} from "./types";

const GMS_ZIP = "axion-2.9-NOESIS-20261126-OFFICIAL-GMS-cheetah.zip";
const VANILLA_ZIP = "axion-2.9-NOESIS-20261126-OFFICIAL-VANILLA-cheetah.zip";
const SNAP_ZIP = "axion-2.7-PROXIMA_BETA-20260603-OFFICIAL-GMS-cheetah.zip";
const DELTA_ZIP = "axion-2.9-NOESIS-20261126-OFFICIAL-GMS-cheetah-delta.zip";
const FW_URL = `${CDN_BASE_URL}/cheetah/fw.zip`;
const UPPER_MD5 = "  ABCDEF0123456789ABCDEF0123456789  ";
const LOWER_MD5 = "abcdef0123456789abcdef0123456789";
const SHA256_HEX = "a".repeat(64);
const live = (
  code = "cheetah", mode: UsbConnectionMode = "adb-device",
  extra: Partial<LiveDeviceInfo> = {}): LiveDeviceInfo => ({
  mode, serial: "SERIAL123", product: code, codename: code, bootloaderUnlocked: true,
  secure: false, maxDownloadSize: 268435456, slotCount: 2, currentSlot: "a", isUserspace: false,
  hasDynamicPartitions: true, isVirtualAb: true, snapshotUpdateStatus: "none",
  superPartitionName: "super", installedVersion: "2.8",
  installedDisplayVersion: "AxionOS 2.8 GMS", installedFlavor: "GMS",
  installedReleaseType: "OFFICIAL", installedIncremental: "eng.axion.20260917",
  installedBuildDateUtc: 1789600000, detectedTopology: "ab-vab", rawProperties: {}, ...extra,
});
const makeRelease = (extra: Partial<OtaReleaseEntry> = {}): OtaReleaseEntry => ({
  datetime: 1795600000, filename: GMS_ZIP, id: "4c55c36b8d6513547a934ccb9fcda0a7",
  romtype: "OFFICIAL", size: 2246807571, url: `${CDN_BASE_URL}/cheetah/${GMS_ZIP}`,
  version: "2.9", pre_incremental: "eng.axion.20260917",
  delta_id: "11112222333344445555666677778888", delta_size: 420000000,
  delta_url: `${CDN_BASE_URL}/cheetah/${DELTA_ZIP}`, ...extra,
});
const cdnFile = (name: string, extra: Partial<CdnFileEntry> = {}): CdnFileEntry => ({
  name, size: 100_000_000, checksum: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", downloads: 10,
  date: "2026-11-26T09:21:52.326Z", url: `/cheetah/${name}`,
  absoluteUrl: `${CDN_BASE_URL}/cheetah/${name}`, ...classifyCdnFile(name), ...extra,
});
const localPkg = (name: string, type: LocalPackageSelection["type"], partitionName?: string) => ({
  file: new File(["pkg"], name), type, partitionName,
});
const localDelta = (preDevice: string[], preBuildIncremental: string): LocalPackageSelection => ({
  file: new File(["zip"], "local-delta.zip"), type: "delta-ota",
  metadata: {
    preDevice, preBuildIncremental, postBuildIncremental: "eng.axion.20261126",
    postTimestamp: 1795600000, otaType: "AB", hasPayloadBin: true, payloadProperties: [],
    hasFastbootInfo: false, fastbootInfoCommands: [], androidInfoRequirements: {}, imageEntries: [],
  },
});
const planFor = (
  mode: FlashMode, code = "cheetah", extra: Partial<FlashPlanRequest> = {}): FlashPlan =>
  buildFlashPlan({
    device: { codename: code, name: code, brand: "test", status: "active", maintainer_ids: ["t"] },
    profile: extra.profile ?? getDeviceFlashProfile(code), liveDevice: null, mode, flavor: "GMS",
    selectedRelease: makeRelease(), selectedCdnFile: null, localPackages: [],
    cdnPartitionImages: {}, preferDelta: true, includeFirmwareOta: false, wipeSuper: false,
    slotOverride: "auto", ...extra,
  });
const cdnImg = (name: string): Record<string, CdnFileEntry> =>
  ({ [classifyCdnFile(name).partitionName ?? name]: cdnFile(name) });
const cdn = (file: string | CdnFileEntry | null, extra?: Partial<FlashPlanRequest>) =>
  planFor("cdn-snapshot", "cheetah", {
    selectedCdnFile: typeof file === "string" ? cdnFile(file) : file, ...extra,
  });
const stepBy = (p: FlashPlan, id: string) => p.steps.find((s) => s.id === id);
const partStep = (p: FlashPlan, part: string) => p.steps.find((s) => s.partition === part);
const sideloadStep = (p: FlashPlan) => p.steps.find((s) => s.type === "adb-sideload");
const issueOf = (p: FlashPlan, id: string) => p.issues.find((i) => i.id === id);
describe("planner", () => {
  it("plans clean flash across Pixel, Galaxian, and miatoll A-only profiles", () => {
    const vb = localPkg("vendor_boot.img", "partition-image", "vendor_boot");
    const cheetah = planFor("clean", "cheetah", { cdnPartitionImages: cdnImg("vendor_boot.img") });
    const galaxian = planFor("clean", "Galaxian", {
      wipeSuper: true, includeFirmwareOta: true,
      localPackages: [vb, localPkg("super_empty.img", "partition-image", "super_empty")],
      selectedRelease: makeRelease({ firmware_url: FW_URL }),
    });
    const miatoll = planFor("clean", "miatoll", {
      cdnPartitionImages: cdnImg("recovery.img"), slotOverride: "all",
      liveDevice: live("cheetah", "adb-device", { detectedTopology: "ab-vab" }),
    });
    assert.equal(cheetah.requiresDestructiveConfirm, true);
    assert.equal(partStep(cheetah, "vendor_boot")?.slotPolicy, "active");
    assert.ok(stepBy(cheetah, "manual-enter-recovery"));
    assert.equal(stepBy(galaxian, "flash-vendor_boot")?.localFile, vb.file);
    assert.equal(stepBy(galaxian, "wipe-super")?.localFile?.name, "super_empty.img");
    assert.equal(stepBy(galaxian, "wipe-super")?.detail,
      "Reset super partition layout using local super_empty.img.");
    assert.ok(stepBy(galaxian, "sideload-firmware-ota"));
    assert.ok(galaxian.cliCommands.some((c) => c.includes("--slot=all vendor_boot")));
    assert.ok(galaxian.cliCommands.includes("fastboot wipe-super super_empty.img"));
    assert.equal(miatoll.topology, "a-only-dynamic");
    assert.equal(issueOf(miatoll, "codename-mismatch")?.severity, "blocker");
    assert.equal(partStep(miatoll, "recovery")?.slotPolicy, "none");
  });
  it("plans OTA delta, firmware OTA, MD5 normalization, and missing release", () => {
    const ota = (liveEx: Partial<LiveDeviceInfo>, relEx: Partial<OtaReleaseEntry>,
      extra?: Partial<FlashPlanRequest>) => planFor("ota-update", "cheetah", {
      flavor: "VANILLA", liveDevice: live("cheetah", "adb-device", liveEx),
      selectedRelease: makeRelease({ filename: VANILLA_ZIP, ...relEx }), ...extra,
    });
    const ok = ota({ installedFlavor: "VANILLA", snapshotUpdateStatus: "merging" },
      { id: UPPER_MD5, delta_id: UPPER_MD5, firmware_url: FW_URL,
        firmware_id: UPPER_MD5, firmware_size: 42_000_000 }, { includeFirmwareOta: true });
    const bad = ota({ installedFlavor: "GMS", installedBuildDateUtc: 1799000000 },
      { id: SHA256_HEX });
    const ids = ok.steps.map((s) => s.id);
    assert.equal(issueOf(ok, "snapshot-active")?.recoveryAction, "cancel-snapshot");
    assert.equal(issueOf(ok, "vanilla-ab-slot-switch")?.severity, "warning");
    assert.ok(ids.indexOf("sideload-firmware-ota") < ids.indexOf("sideload-ota-package"));
    assert.equal(stepBy(ok, "download-ota-package")?.artifactMd5, LOWER_MD5);
    assert.equal(stepBy(ok, "download-ota-package")?.detail,
      "Download and verify the delta update package.");
    assert.equal(stepBy(ok, "sideload-ota-package")?.artifactMd5, LOWER_MD5);
    assert.match(stepBy(ok, "sideload-ota-package")?.detail ?? "",
      /switch to the full update if verification fails/);
    assert.equal(stepBy(ok, "sideload-ota-package")?.fallbackStep?.artifactMd5, LOWER_MD5);
    for (const id of ["flavor-mismatch", "not-newer-build", "delta-incremental-mismatch"]) {
      assert.equal(issueOf(bad, id)?.severity, "warning");
    }
    assert.equal(stepBy(bad, "download-ota-package")?.artifactMd5, "");
    assert.equal(sideloadStep(bad)?.artifactFilename, VANILLA_ZIP);
    assert.equal(sideloadStep(bad)?.artifactMd5, "");
    const missing = planFor("ota-update", "cheetah", { selectedRelease: null });
    assert.equal(issueOf(missing, "no-release-selected")?.severity, "blocker");
    assert.equal(missing.steps.length, 0);
  });
  it("fails closed on empty OTA URLs and handles delta fallback SHA-256 or missing URL", () => {
    const emptyFull = planFor("ota-update", "cheetah", {
      preferDelta: false, selectedRelease: makeRelease({ url: "http://insecure.example/ota.zip" }),
    });
    const deltaNoUrl = planFor("ota-update", "cheetah", {
      liveDevice: live(), selectedRelease: makeRelease({ url: "http://insecure.example/full.zip" }),
    });
    const deltaSha = planFor("ota-update", "cheetah", {
      liveDevice: live(), selectedRelease: makeRelease({ id: SHA256_HEX, delta_id: UPPER_MD5 }),
    });
    assert.equal(issueOf(emptyFull, "ota-missing-url")?.severity, "blocker");
    assert.equal(emptyFull.steps.length, 0);
    assert.equal(stepBy(deltaNoUrl, "sideload-ota-package")?.fallbackStep, undefined);
    assert.doesNotMatch(stepBy(deltaNoUrl, "sideload-ota-package")?.detail ?? "",
      /switch to the full update|fallback/i);
    assert.equal(stepBy(deltaSha, "sideload-ota-package")?.artifactMd5, LOWER_MD5);
    assert.equal(stepBy(deltaSha, "sideload-ota-package")?.fallbackStep?.artifactMd5, "");
  });
  it("isolates OTA, CDN, and sideload entry from mismatched live devices", () => {
    const wrong = live("panther", "adb-sideload", {
      installedFlavor: "VANILLA", installedIncremental: "eng.axion.20260917",
      installedBuildDateUtc: 1799000000, detectedTopology: "samsung-recovery-only",
    });
    const ota = planFor("ota-update", "cheetah", { liveDevice: wrong });
    const cdnSnap = cdn(SNAP_ZIP, { liveDevice: wrong });
    assert.equal(issueOf(ota, "codename-mismatch")?.severity, "blocker");
    assert.equal(ota.topology, "ab-vab");
    for (const id of ["flavor-mismatch", "not-newer-build", "fastboot-unsupported"]) {
      assert.equal(issueOf(ota, id), undefined);
    }
    assert.equal(sideloadStep(ota)?.artifactFilename, GMS_ZIP);
    assert.ok(stepBy(ota, "enter-adb-sideload") && stepBy(cdnSnap, "enter-adb-sideload"));
    assert.equal(issueOf(cdnSnap, "codename-mismatch")?.severity, "blocker");
  });
  it("plans CDN snapshots, MD5 normalization, and fails closed on invalid CDN entries", () => {
    const updateZip = cdn(cdnFile("cheetah-2.9-img.zip", { checksum: UPPER_MD5 }));
    const superWipe = cdn(cdnFile("super_empty.img", { checksum: SHA256_HEX }));
    const snapUrl = `${CDN_BASE_URL}/cheetah/${SNAP_ZIP}`;
    const otaSnap = cdn(cdnFile(SNAP_ZIP, { absoluteUrl: `  ${snapUrl}  `, checksum: UPPER_MD5 }));
    const noPart = cdn(cdnFile("boot.img", { partitionName: "   " }));
    const unknown = cdn(cdnFile("target_files.zip"));
    const noUrl = cdn(cdnFile(SNAP_ZIP, { absoluteUrl: "   " }));
    assert.ok(updateZip.requiresDestructiveConfirm && superWipe.requiresDestructiveConfirm);
    assert.equal(stepBy(updateZip, "download-cdn-updatepackage")?.artifactMd5, LOWER_MD5);
    assert.equal(stepBy(superWipe, "download-cdn-super_empty")?.artifactMd5, "");
    assert.equal(stepBy(superWipe, "wipe-super-cdn")?.detail,
      "Reset super partition layout using super_empty.img.");
    assert.equal(stepBy(otaSnap, "download-cdn-ota")?.artifactUrl, snapUrl);
    assert.equal(stepBy(otaSnap, "download-cdn-ota")?.artifactMd5, LOWER_MD5);
    assert.equal(stepBy(otaSnap, "download-cdn-ota")?.detail,
      "Download and verify the selected file.");
    assert.equal(stepBy(otaSnap, "sideload-cdn-ota")?.artifactMd5, LOWER_MD5);
    assert.equal(stepBy(otaSnap, "sideload-cdn-ota")?.detail,
      "Install the selected file over ADB Sideload.");
    assert.ok(updateZip.cliCommands.includes("fastboot update cheetah-2.9-img.zip"));
    assert.ok(superWipe.cliCommands.includes("fastboot wipe-super super_empty.img"));
    assert.equal(otaSnap.requiresDestructiveConfirm, false);
    assert.deepEqual(partStep(cdn("vendor_dlkm.img"), "vendor_dlkm")?.requiredUsbMode,
      ["fastbootd"]);
    const cdnDeltaNotice = issueOf(
      cdn(DELTA_ZIP, { selectedRelease: null }), "cdn-delta-base-notice",
    );
    assert.equal(cdnDeltaNotice?.recoveryAction, undefined);
    assert.equal(cdnDeltaNotice?.title, "Check installed build before flashing delta");
    assert.equal(issueOf(cdn(null), "no-cdn-file-selected")?.title, "No file selected");
    assert.equal(issueOf(cdn(null), "no-cdn-file-selected")?.severity, "blocker");
    assert.equal(issueOf(noPart, "cdn-missing-partition")?.severity, "blocker");
    assert.equal(issueOf(unknown, "cdn-unknown-file")?.severity, "blocker");
    assert.equal(issueOf(noUrl, "cdn-missing-url")?.severity, "blocker");
    assert.equal(noPart.steps.length + unknown.steps.length + noUrl.steps.length +
      cdn(null).steps.length, 0);
  });
  it("orders local fastboot, super_empty, destructive summaries, and sideload ranking", () => {
    const local = planFor("local-package", "cheetah", {
      liveDevice: live(),
      localPackages: [
        localPkg("system.img", "partition-image", "system"),
        localPkg("boot.img", "partition-image", "boot"),
        localPkg("custom_super.img", "partition-image", "super_empty"),
        localPkg("cheetah img.zip", "fastboot-updatepackage"),
        localPkg("copy-partitions.zip", "unknown"),
        localDelta(["panther"], "eng.axion.20260801"),
        localPkg("firmware-cheetah.zip", "firmware-ota"),
      ],
    });
    const ids = local.steps.map((s) => s.id);
    assert.ok(ids.indexOf("local-flash-boot-1") < ids.indexOf("local-wipe-super-2"));
    assert.ok(ids.indexOf("local-wipe-super-2") < ids.indexOf("local-updatepackage-3"));
    assert.ok(ids.indexOf("local-updatepackage-3") < ids.indexOf("local-flash-system-0"));
    assert.equal(issueOf(local, "local-device-mismatch-5")?.severity, "blocker");
    assert.equal(issueOf(local, "local-delta-mismatch-5")?.recoveryAction, "fallback-full-ota");
    assert.deepEqual(partStep(local, "system")?.requiredUsbMode, ["fastbootd"]);
    assert.deepEqual(partStep(local, "boot")?.requiredUsbMode, ["fastboot"]);
    assert.equal(partStep(local, "boot")?.detail, "Flash boot.img to boot.");
    assert.equal(stepBy(local, "local-wipe-super-2")?.title, "Wipe super (custom_super.img)");
    assert.equal(stepBy(local, "local-wipe-super-2")?.detail,
      "Reset super partition layout using local custom_super.img.");
    assert.match(local.destructiveSummary ?? "", /Wiping super.*Flashing Fastboot update/);
    assert.ok(local.cliCommands.includes("fastboot update 'cheetah img.zip'"));
    assert.deepEqual(
      local.steps.filter((s) => s.type === "adb-sideload").map((s) => s.artifactFilename),
      ["firmware-cheetah.zip", "local-delta.zip", "copy-partitions.zip"]);
    assert.equal(stepBy(local, "local-sideload-0")?.detail,
      "Install the local .zip file over ADB Sideload.");
  });
  it("blocks empty local queues, missing partitions, and non-zip unknown files", () => {
    const lp = (pkgs: LocalPackageSelection[], code = "cheetah") =>
      planFor("local-package", code, { localPackages: pkgs });
    const noPkgs = lp([]);
    const badPart = lp([localPkg("custom.img", "partition-image", "   ")]);
    const badUnknown = lp([localPkg("notes.txt", "unknown"), localPkg(".zip", "unknown")]);
    const legacySys = lp([localPkg("system.img", "partition-image", "system")], "lavender");
    assert.equal(issueOf(noPkgs, "no-local-packages")?.severity, "blocker");
    assert.equal(issueOf(noPkgs, "no-local-packages")?.title, "No local files selected");
    assert.equal(issueOf(badPart, "local-missing-partition-0")?.severity, "blocker");
    assert.equal(issueOf(badUnknown, "local-unknown-file-0")?.severity, "blocker");
    assert.equal(issueOf(badUnknown, "local-unknown-file-1")?.severity, "blocker");
    assert.equal(noPkgs.steps.length + badPart.steps.length + badUnknown.steps.length, 0);
    assert.deepEqual(partStep(legacySys, "system")?.requiredUsbMode, ["fastboot"]);
  });
  it("blocks locked bootloaders and static or live-detected Samsung fastboot", () => {
    const locked = (code: string) => planFor("clean", "cheetah", {
      cdnPartitionImages: cdnImg("vendor_boot.img"),
      liveDevice: live(code, "fastboot", { bootloaderUnlocked: false }),
    });
    const sam = planFor("clean", "a52sxq",
      { liveDevice: live("a52sxq", "adb-device", { bootloaderUnlocked: false }) });
    const liveSam = live("galaxytest", "adb-device", { detectedTopology: "samsung-recovery-only" });
    const gal = (m: FlashMode, extra?: Partial<FlashPlanRequest>) =>
      planFor(m, "galaxytest", { liveDevice: liveSam, ...extra });
    const liveLocal = gal("local-package", { localPackages: [
      localPkg("boot.img", "partition-image", "boot"),
      localPkg("super_empty.img", "partition-image", "super_empty"),
      localPkg("cheetah-img.zip", "fastboot-updatepackage"),
      localPkg(GMS_ZIP, "full-ota"),
    ] });
    const liveUpdateOnly = gal("local-package", { localPackages: [
      localPkg("cheetah-img.zip", "fastboot-updatepackage"),
    ] });
    assert.equal(issueOf(locked("panther"), "codename-mismatch")?.severity, "blocker");
    assert.equal(issueOf(locked("panther"), "bootloader-locked"), undefined);
    assert.equal(issueOf(locked("cheetah"), "bootloader-locked")?.severity, "blocker");
    assert.equal(issueOf(sam, "fastboot-unsupported")?.severity, "blocker");
    assert.equal(issueOf(sam, "bootloader-locked"), undefined);
    assert.equal(issueOf(planFor("ota-update", "a52sxq",
      { liveDevice: live("a52sxq", "adb-sideload") }), "fastboot-unsupported"), undefined);
    for (const plan of [
      gal("clean"), gal("cdn-snapshot", { selectedCdnFile: cdnFile("boot.img") }),
      liveLocal, liveUpdateOnly,
    ]) {
      assert.equal(issueOf(plan, "fastboot-unsupported")?.severity, "blocker");
    }
    assert.equal(stepBy(liveLocal, "reboot-to-recovery"), undefined);
    assert.equal(stepBy(liveLocal, "local-flash-boot-0"), undefined);
    assert.equal(stepBy(liveLocal, "local-wipe-super-1"), undefined);
    assert.equal(stepBy(liveLocal, "local-updatepackage-2"), undefined);
    assert.ok(stepBy(liveLocal, "reboot-to-sideload"));
    assert.ok(liveLocal.cliCommands.every((c) => !c.startsWith("fastboot ")));
    assert.equal(liveUpdateOnly.steps.length, 0);
    assert.equal(liveUpdateOnly.cliCommands.length, 0);
    assert.equal(issueOf(gal("ota-update"), "fastboot-unsupported"), undefined);
  });
  it("limits VANILLA A/B slot-switch completion text to ROM OTA and unknown zip steps", () => {
    const vanCdn = (name: string) => cdn(name, { flavor: "VANILLA" });
    const vanLocal = (pkgs: LocalPackageSelection[]) =>
      planFor("local-package", "cheetah", { flavor: "VANILLA", localPackages: pkgs });
    for (const name of ["boot.img", "firmware-cheetah.zip", "cheetah-2.9-img.zip"]) {
      assert.doesNotMatch(stepBy(vanCdn(name), "complete")?.detail ?? "", /switch slots/i);
    }
    assert.match(stepBy(vanCdn(VANILLA_ZIP), "complete")?.detail ?? "", /switch slots/i);
    for (const pkgs of [
      [localPkg("boot.img", "partition-image", "boot")],
      [localPkg("cheetah-img.zip", "fastboot-updatepackage")],
      [localPkg("firmware-cheetah.zip", "firmware-ota")],
    ]) {
      assert.doesNotMatch(stepBy(vanLocal(pkgs), "complete")?.detail ?? "", /switch slots/i);
    }
    for (const pkgs of [
      [localPkg(VANILLA_ZIP, "full-ota")],
      [localDelta(["cheetah"], "eng.axion.20260917")],
      [localPkg("addon.zip", "unknown")],
    ]) {
      assert.match(stepBy(vanLocal(pkgs), "complete")?.detail ?? "", /switch slots/i);
    }
  });
});
