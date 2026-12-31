// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addCommonDeviceChecks, addOtaMatchIssues, addVanillaSlotSwitchWarning, createAccumulator,
  finalizeFastbootAndModeChecks, findCdnPartitionImage, findLocalPartitionPackage,
  findProfileSlotPolicy, formatFastbootFlashCli, getNormalizedPartitionName, isDynamicTopology,
  pushIssue, resolveEffectiveSlotPolicy, resolveEffectiveTopology, resolvePartitionUsbModes,
  validateLocalPackageMetadata,
  type FlashPlanRequest, type PlanAccumulator,
} from "./plannerChecks";
import type {
  CdnFileEntry, DeviceFlashProfile, DeviceTopologyType, LiveDeviceInfo, LocalPackageSelection,
  OfficialDeviceSummary, OtaMatchEvaluation, SlotFlashPolicy, UsbConnectionMode, ZipOtaMetadata,
} from "./types";

const DEV: OfficialDeviceSummary = { codename: "cheetah", name: "Phone", brand: "Generic",
  status: "active", maintainer_ids: ["d"] };
const PROF: DeviceFlashProfile = { codename: "cheetah", topology: "ab-vab", supportsFastboot: true,
  supportsDynamicPartitions: true, supportsVirtualAb: true, supportsWipeSuper: true,
  wipeSuperRecommendedFromStock: false, recoveryEntry: "fastboot-reboot-recovery",
  bootstrapPartitions: [{ partition: "boot", filename: "boot.img", slotPolicy: "active" }],
  recoveryEntryHint: "fastboot reboot recovery", notes: [], source: "registry" };
const SAM: DeviceFlashProfile = { ...PROF, codename: "a52sxq", topology: "samsung-recovery-only",
  supportsFastboot: false };
const LIVE: LiveDeviceInfo = { mode: "fastboot", serial: "DEV0001", product: "cheetah",
  codename: "cheetah", bootloaderUnlocked: true, secure: true, maxDownloadSize: 268435456,
  slotCount: 2, currentSlot: "a", isUserspace: false, hasDynamicPartitions: true, isVirtualAb: true,
  snapshotUpdateStatus: "none", superPartitionName: "super", installedVersion: "2.8",
  installedDisplayVersion: "2.8", installedFlavor: "GMS", installedReleaseType: "OFFICIAL",
  installedIncremental: "eng.axion.20260917", installedBuildDateUtc: 1789603200,
  detectedTopology: "ab-vab", rawProperties: {} };
const WRONG_LIVE: LiveDeviceInfo = { ...LIVE, codename: "panther", product: "panther" };
const MATCH: OtaMatchEvaluation = { eligibleForDelta: false, deltaAvailable: true, deltaReason: "",
  deltaSavingsBytes: 0, hasFirmwareOta: false, isNewerThanInstalled: true, isFlavorMismatch: false,
  isMajorUpgrade: false, recommendedType: "full-ota", recommendedUrl: "", recommendedFilename: "",
  recommendedSize: 0, recommendedMd5: "", fallbackFullUrl: "", fallbackFullFilename: "",
  fallbackFullSize: 0, fallbackFullMd5: "" };
const META: ZipOtaMetadata = { preDevice: ["cheetah"], preBuildIncremental: null,
  postBuildIncremental: "eng.axion.20261126", postTimestamp: 1795600000, otaType: "AB",
  hasPayloadBin: true, payloadProperties: [], hasFastbootInfo: false, fastbootInfoCommands: [],
  androidInfoRequirements: {}, imageEntries: [] };
const REQ: FlashPlanRequest = { device: DEV, profile: PROF, liveDevice: LIVE, mode: "clean",
  flavor: "GMS", selectedRelease: null, selectedCdnFile: null, localPackages: [],
  cdnPartitionImages: {}, preferDelta: false, includeFirmwareOta: false, wipeSuper: false,
  slotOverride: "auto" };

function collect(fn: (acc: PlanAccumulator) => void) {
  const acc = createAccumulator();
  fn(acc);
  return acc.issues;
}
const runCommon = (o: Partial<FlashPlanRequest>) =>
  collect((acc) => addCommonDeviceChecks({ ...REQ, ...o }, acc));
function runMeta(
  type: LocalPackageSelection["type"], meta: Partial<ZipOtaMetadata>, idx: number,
  o: Partial<FlashPlanRequest> = {}
) {
  const pkg = { file: new File(["z"], "p.zip"), type, metadata: { ...META, ...meta } };
  return collect((acc) => validateLocalPackageMetadata(pkg, idx, { ...REQ, ...o }, acc));
}
function runFinal(
  o: Partial<FlashPlanRequest>, usesFastboot = false, requiredUsbMode?: UsbConnectionMode[]
) {
  return collect((acc) => {
    acc.usesFastboot = usesFastboot;
    if (requiredUsbMode) {
      acc.steps.push({ id: "s", type: "adb-sideload", title: "T", detail: "D", requiredUsbMode });
    }
    finalizeFastbootAndModeChecks({ ...REQ, ...o }, acc);
  });
}

describe("plannerChecks", () => {
  it("routes logical partitions to fastbootd only on dynamic topologies", () => {
    const leg = { ...PROF, topology: "ab-legacy" as const, supportsDynamicPartitions: false };
    const rows: Array<[string, DeviceTopologyType, DeviceFlashProfile, UsbConnectionMode]> = [
      ["system", "ab-vab", PROF, "fastbootd"], ["system_other", "ab-dynamic", PROF, "fastbootd"],
      ["vendor_dlkm_a", "a-only-dynamic", PROF, "fastbootd"], ["boot", "ab-vab", PROF, "fastboot"],
      ["vendor_boot_b", "ab-vab", PROF, "fastboot"], ["system", "ab-legacy", leg, "fastboot"],
      ["vendor", "a-only-legacy", leg, "fastboot"],
    ];
    for (const [part, topo, prof, mode] of rows) {
      assert.deepEqual(resolvePartitionUsbModes(part, topo, prof), [mode]);
    }
    assert.equal(isDynamicTopology("ab-vab", leg), true);
    assert.equal(isDynamicTopology("ab-legacy", PROF), false);
    assert.equal(isDynamicTopology("unknown", PROF), true);
    assert.equal(isDynamicTopology("samsung-recovery-only", leg), false);
  });
  it("applies live detectedTopology only when identity matches or both fields are empty", () => {
    const p = { ...PROF, codename: " cheetah ", topology: "ab-dynamic" as const };
    const rows: Array<[DeviceFlashProfile, Partial<LiveDeviceInfo>, DeviceTopologyType]> = [
      [p, { codename: "CHEETAH", product: "other" }, "ab-vab"],
      [p, { codename: "  ", product: "CHEETAH " }, "ab-vab"],
      [p, { codename: " ", product: "" }, "ab-vab"],
      [p, { codename: "", product: "panther", detectedTopology: "ab-legacy" }, "ab-dynamic"],
      [SAM, { codename: "", product: "" }, "samsung-recovery-only"],
    ];
    for (const [prof, live, exp] of rows) {
      assert.equal(resolveEffectiveTopology(prof, { ...LIVE, ...live }), exp);
    }
  });
  it("resolves findProfileSlotPolicy with trimming, dual a+b upgrade, and fallback", () => {
    const p: DeviceFlashProfile = { ...PROF, bootstrapPartitions: [
      { partition: " Vendor_Boot ", filename: "v.img", slotPolicy: "all" },
      { partition: "boot", filename: "ba.img", slotPolicy: "a" },
      { partition: "boot", filename: "bb.img", slotPolicy: "b" },
      { partition: "init_boot", filename: "ia.img", slotPolicy: "a" },
    ] };
    assert.deepEqual([" vendor_boot ", "boot", "init_boot", "dtbo", " "].map(
      (n) => findProfileSlotPolicy(p, n)), ["all", "all", "a", "active", "active"]);
  });
  it("resolves effective slot policies for A-only, overrides, and A/B fallbacks", () => {
    const fn = resolveEffectiveSlotPolicy;
    assert.deepEqual([fn("all", "a", false), fn("active", "b", true), fn("none", "auto", true),
      fn("ab-suffix", "auto", true)], ["none", "b", "active", "ab-suffix"]);
  });
  it("formats fastboot CLI flags, preserves explicit suffixes, and quotes unsafe tokens", () => {
    const rows: Array<[string, string, SlotFlashPolicy, string]> = [
      ["boot", "boot.img", "all", "--slot=all boot boot.img"],
      ["boot_a", "boot.img", "all", "boot_a boot.img"],
      ["boot_b", "boot.img", "a", "boot_b boot.img"],
      ["boot_a", "boot.img", "b", "boot_a boot.img"],
      ["boot_a", "boot.img", "active", "boot_a boot.img"],
      ["boot_ab", "boot.img", "ab-suffix", "boot_ab boot.img"],
      ["boot_ab", "boot.img", "all", "boot_ab boot.img"],
      ["boot_a", "boot.img", "ab-suffix", "boot_a boot.img"],
      ["vendor_boot_a:default", "boot.img", "b", "vendor_boot_a:default boot.img"],
      ["vendor_boot:default", "boot.img", "ab-suffix", "vendor_boot_ab:default boot.img"],
      ["_a", "boot.img", "all", "--slot=all _a boot.img"],
      ["_ab", "boot.img", "all", "--slot=all _ab boot.img"],
      ["boot", "boot (1).img", "active", "boot 'boot (1).img'"],
      ["boot", "a'b$1.img", "active", "boot 'a'\\''b$1.img'"],
      ["vendor boot", "vb.img", "ab-suffix", "'vendor boot_ab' vb.img"],
      ["boot$(id)", "boot.img", "active", "'boot$(id)' boot.img"],
    ];
    for (const [part, file, policy, exp] of rows) {
      assert.equal(formatFastbootFlashCli(part, file, policy), `fastboot flash ${exp}`);
    }
  });
  it("normalizes partition names and resolves local partition packages", () => {
    const mk = (n: string, partitionName?: string): LocalPackageSelection =>
      ({ file: new File(["x"], n), type: "partition-image", partitionName });
    const [byName, byFile, byWs] = [mk("c.img", "  Vendor_Boot "), mk("DTBO.IMG"),
      mk(" INIT_BOOT.IMG ", "   ")];
    const nonPart: LocalPackageSelection = { file: new File(["x"], "boot.img"), type: "full-ota" };
    assert.deepEqual([byName, byFile, byWs].map(getNormalizedPartitionName),
      ["vendor_boot", "", ""]);
    assert.deepEqual([
      findLocalPartitionPackage([nonPart, byName, byFile], "vendor_boot"),
      findLocalPartitionPackage([nonPart, byName, byFile], "dtbo", "dtbo.img"),
      findLocalPartitionPackage([nonPart, byWs], "init_boot", " init_boot.img "),
      findLocalPartitionPackage([nonPart], "boot", "boot.img"),
    ], [byName, byFile, byWs, undefined]);
  });
  it("resolves CDN partition images across exact, lowercase, and value fallbacks", () => {
    const mkCdn = (name: string, partitionName?: string): CdnFileEntry => ({
      name, size: 1, checksum: "", downloads: 0, date: "", url: "", absoluteUrl: "",
      type: "partition-image", partitionName,
    });
    const exact = mkCdn("exact.img");
    const lower = mkCdn("lower.img");
    const byPart = mkCdn("alt.img", "  Boot ");
    const byFile = mkCdn("RECOVERY.IMG");
    const undef = undefined as unknown as CdnFileEntry;
    assert.equal(findCdnPartitionImage({ BOOT: exact, boot: lower }, "BOOT", "boot.img"), exact);
    assert.equal(findCdnPartitionImage({ BOOT: undef, boot: lower }, "BOOT", "boot.img"), lower);
    assert.equal(
      findCdnPartitionImage({ BOOT: undef, boot: undef, other: byPart }, "BOOT", "boot.img"),
      byPart,
    );
    assert.equal(
      findCdnPartitionImage({ RECOVERY: undef, other: byFile }, "RECOVERY", " recovery.img "),
      byFile,
    );
    assert.equal(findCdnPartitionImage({ other: byFile }, "toString", ""), undefined);
    assert.equal(findCdnPartitionImage({ BOOT: undef }, "   ", "   "), undefined);
  });
  it("deduplicates accumulator issues, omits undefined recoveryAction, and gates VANILLA warning", () => {
    const dup = collect((acc) => {
      pushIssue(acc, {
        id: "dup", severity: "warning", title: "First", detail: "One", recoveryAction: undefined,
      });
      pushIssue(acc, { id: "dup", severity: "blocker", title: "Second", detail: "Two" });
    });
    const van = collect((acc) => {
      addVanillaSlotSwitchWarning("GMS", true, acc);
      addVanillaSlotSwitchWarning("VANILLA", false, acc);
      addVanillaSlotSwitchWarning("VANILLA", true, acc);
    });
    assert.equal(Object.hasOwn(dup[0] ?? {}, "recoveryAction"), false);
    assert.deepEqual([dup.map((i) => i.title), van.map((i) => i.id)],
      [["First"], ["vanilla-ab-slot-switch"]]);
  });
  it("checks codename fallback, snapshots, and profile notes in addCommonDeviceChecks", () => {
    const bad = runCommon({ device: { ...DEV, codename: " cheetah " },
      liveDevice: { ...LIVE, codename: "   ", product: "panther",
        snapshotUpdateStatus: "snapshotted" } });
    assert.ok(bad.length === 1 && bad[0]?.id === "codename-mismatch" &&
      bad[0].detail.includes("'panther'") && bad[0].detail.includes("'cheetah'") &&
      !bad[0].detail.includes("'   '"));
    const ok = { ...LIVE, codename: "  ", product: "CHEETAH" };
    assert.equal(runCommon({ liveDevice: ok }).length, 0);
    const notes: DeviceFlashProfile["notes"] = ([["i1", "info"], ["c1", "critical"],
      ["w1", "warning"]] as const).map(([id, s]) => ({ id, severity: s, title: id, detail: id }));
    const snap = runCommon({ liveDevice: { ...LIVE, snapshotUpdateStatus: "snapshotted" },
      profile: { ...PROF, notes } });
    assert.deepEqual(snap.map((i) => [i.id, i.severity, i.recoveryAction]), [
      ["snapshot-active", "blocker", "cancel-snapshot"], ["device-note-i1", "info", undefined],
      ["device-note-c1", "warning", undefined], ["device-note-w1", "warning", undefined],
    ]);
    const [merging] = runCommon({ liveDevice: { ...LIVE, snapshotUpdateStatus: "merging" } });
    const [unmerged] = runCommon({ liveDevice: { ...LIVE, snapshotUpdateStatus: "unmerged" } });
    assert.deepEqual([merging?.id, merging?.title],
      ["snapshot-active", "Pending system update on phone"]);
    assert.match(merging?.detail ?? "", /unfinished update \(merging\)/);
    assert.deepEqual([unmerged?.id, unmerged?.title],
      ["snapshot-status-unverified", "Check pending system update state"]);
  });
  it("emits OTA delta fallback and upgrade, flavor, and downgrade warnings", () => {
    const ota = (preferDelta: boolean, patch: Partial<OtaMatchEvaluation>) =>
      collect((acc) => addOtaMatchIssues(preferDelta, { ...MATCH, ...patch }, acc));
    const [full] = ota(true, { deltaReason: " Base. ", fallbackFullUrl: "https://e/f" });
    const [empty] = ota(true, { deltaReason: "  ", fallbackFullUrl: " " });
    assert.deepEqual([full?.title, full?.recoveryAction, full?.detail], [
      "Delta update cannot be applied", "fallback-full-ota", "Base. Full OTA will be used instead.",
    ]);
    assert.deepEqual([empty?.recoveryAction, empty?.detail],
      [undefined, "No full OTA fallback is available for this release."]);
    const warn = ota(false, { isMajorUpgrade: true, isFlavorMismatch: true,
      isNewerThanInstalled: false });
    assert.deepEqual(warn.map((i) => i.id),
      ["major-upgrade-clean-flash", "flavor-mismatch", "not-newer-build"]);
    assert.match(
      warn[0]?.detail ?? "", /Updating across major AxionOS versions without wiping data/,
    );
  });
  it("validates local archive targets and ignores mismatched connected devices", () => {
    const [bad] = runMeta("full-ota", { preDevice: ["panther"] }, 0);
    const [mis] = runMeta("full-ota", { preDevice: ["panther"] }, 2, { liveDevice: WRONG_LIVE });
    assert.deepEqual([bad?.id, bad?.severity, mis?.id, mis?.severity],
      ["local-device-mismatch-0", "blocker", "local-device-mismatch-2", "blocker"]);
    const okMeta = { preDevice: [], androidInfoRequirements: { product: ["aosp_cheetah"] } };
    const matchedLive = { ...LIVE, product: "aosp_cheetah" };
    assert.equal(runMeta("full-ota", okMeta, 1, { liveDevice: matchedLive }).length, 0);
  });
  it("validates local delta base, trims preBuildIncremental, and ignores mismatched live", () => {
    const rel = { datetime: 1, filename: "f", id: "1", romtype: "O", size: 1,
      url: "https://e/f", version: "2" };
    const d = (
      pre: string, i: number, o?: Partial<FlashPlanRequest>,
      k: LocalPackageSelection["type"] = "delta-ota"
    ) => runMeta(k, { preBuildIncremental: pre }, i, o)[0];
    assert.deepEqual([d(" \r\n", 0), d(" eng.axion.20260917\r\n", 1)], [undefined, undefined]);
    const bad = d(" eng.axion.20260801 ", 2, { selectedRelease: rel }, "dev-delta-ota");
    const unv = d(" eng.axion.20260801 ", 3, { liveDevice: null });
    const mSame = d("eng.axion.20260917", 4, { liveDevice: WRONG_LIVE });
    const mDiff = d("eng.axion.20260801", 5, { liveDevice: WRONG_LIVE });
    assert.deepEqual([bad?.id, bad?.severity, bad?.recoveryAction],
      ["local-delta-mismatch-2", "blocker", "fallback-full-ota"]);
    assert.deepEqual([unv?.id, unv?.severity, unv?.recoveryAction],
      ["local-delta-unverified-3", "warning", undefined]);
    assert.ok(bad?.detail.includes("(eng.axion.20260801)") &&
      unv?.title === "Check installed build for 'p.zip'" &&
      unv.detail.includes("This delta requires installed build 'eng.axion.20260801'"));
    assert.deepEqual([mSame?.id, mSame?.severity, mDiff?.id, mDiff?.severity],
      ["local-delta-unverified-4", "warning", "local-delta-unverified-5", "warning"]);
  });
  it("blocks unsupported fastboot on static or live Samsung profiles and locked phones", () => {
    const [clean] = runFinal({ mode: "clean", profile: SAM, liveDevice: null });
    const [locked] = runFinal({ liveDevice: { ...LIVE, bootloaderUnlocked: false } }, true);
    assert.deepEqual([clean?.id, clean?.severity, locked?.id, locked?.severity],
      ["fastboot-unsupported", "blocker", "bootloader-locked", "blocker"]);
    const samDev: OfficialDeviceSummary = { ...DEV, codename: "a52sxq" };
    const samProf: DeviceFlashProfile = { ...PROF, codename: "a52sxq", topology: "unknown",
      supportsFastboot: true };
    const samLive: LiveDeviceInfo = { ...LIVE, codename: "a52sxq", product: "a52sxq",
      mode: "adb-device", detectedTopology: "samsung-recovery-only", bootloaderUnlocked: false };
    const liveClean = runFinal({ device: samDev, mode: "clean", profile: samProf,
      liveDevice: samLive }, false, ["fastboot"]);
    const liveStep = runFinal({ device: samDev, mode: "ota-update", profile: samProf,
      liveDevice: samLive }, true, ["fastboot"]);
    assert.deepEqual([liveClean, liveStep].map((xs) => xs.map((i) => [i.id, i.severity])),
      [[["fastboot-unsupported", "blocker"]], [["fastboot-unsupported", "blocker"]]]);
    assert.deepEqual([
      runFinal({ device: samDev, mode: "ota-update", profile: SAM,
        liveDevice: { ...samLive, mode: "adb-sideload" } }),
      runFinal({ liveDevice: samLive }, true, ["fastboot"]),
      runFinal({ liveDevice: { ...WRONG_LIVE, mode: "fastboot", bootloaderUnlocked: false } },
        true, ["adb-sideload"]),
    ], [[], [], []]);
  });
  it("emits USB mode hints for fastboot and recovery sideload but skips adb-device", () => {
    type Row = [UsbConnectionMode, UsbConnectionMode[], string | undefined, string | undefined];
    const rows: Row[] = [
      ["adb-device", ["fastboot"], "mode-switch-bootloader", "reboot-bootloader"],
      ["fastboot", ["adb-sideload"], "mode-switch-recovery", "reboot-recovery"],
      ["fastbootd", ["adb-recovery"], "mode-switch-recovery", "reboot-recovery"],
      ["fastbootd", ["adb-device"], undefined, undefined],
    ];
    for (const [liveMode, stepModes, id, action] of rows) {
      const [issue] = runFinal({ liveDevice: { ...LIVE, mode: liveMode } }, false, stepModes);
      assert.deepEqual([issue?.id, issue?.recoveryAction], [id, action]);
      if (id === "mode-switch-recovery") {
        assert.match(issue?.detail ?? "", /while these steps install over Recovery ADB Sideload/);
      }
    }
  });
  it("skips bootloader-locked only for AxionOS devices connected in ADB mode", () => {
    const axionDisplay = "2-20260606-UNOFFICIAL-GMS-Pacman";
    const base: LiveDeviceInfo = {
      ...LIVE, mode: "adb-device", bootloaderUnlocked: false,
      installedVersion: null, installedDisplayVersion: null, installedReleaseType: null,
    };
    const skipped: LiveDeviceInfo[] = [
      { ...base, installedDisplayVersion: axionDisplay },
      { ...base, rawProperties: { "ro.axion.device": "cheetah" } },
      { ...base, rawProperties: { "ro.axion.version": "2.8" } },
    ];
    for (const liveDevice of skipped) {
      assert.deepEqual(runFinal({ liveDevice }, true), []);
    }
    const blocked: LiveDeviceInfo[] = [
      { ...base, mode: "fastboot", installedDisplayVersion: axionDisplay },
      { ...base, mode: "disconnected", installedDisplayVersion: axionDisplay },
      base,
      { ...base, installedVersion: "   ", installedDisplayVersion: "   ",
        installedReleaseType: "   " },
    ];
    for (const liveDevice of blocked) {
      const [issue] = runFinal({ liveDevice }, true);
      assert.deepEqual([issue?.id, issue?.severity], ["bootloader-locked", "blocker"]);
    }
  });
});
