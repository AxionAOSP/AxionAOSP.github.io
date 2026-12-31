// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CDN_BASE_URL, classifyCdnFile, evaluateOtaMatch, parseCdnDirectoryListing,
  parseOfficialDevicesPayload, parseOtaJsonPayload } from "./otaMatch";
import type { LiveDeviceInfo, OtaReleaseEntry } from "./types";

const FULL_MD5 = "4c55c36b8d6513547a934ccb9fcda0a7";
const DELTA_MD5 = "11112222333344445555666677778888";
const FW_MD5 = "abcdef1234567890abcdef1234567890";
const SHA256_UPPER = "A1B2C3D4".repeat(8);
const BUILD = "axion-2.9-NOESIS-20261126-OFFICIAL";
const CHEETAH_ZIP = `${BUILD}-GMS-cheetah.zip`;

function makeLiveDevice(overrides: Partial<LiveDeviceInfo> = {}): LiveDeviceInfo {
  return {
    mode: "adb-device",
    serial: "TESTSERIAL",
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
    snapshotUpdateStatus: "none",
    superPartitionName: "super",
    installedVersion: "2.8",
    installedDisplayVersion: "AxionOS 2.8 GMS",
    installedFlavor: "GMS",
    installedReleaseType: "OFFICIAL",
    installedIncremental: "eng.axion.20260917",
    installedBuildDateUtc: 1789600000,
    detectedTopology: "ab-vab",
    rawProperties: {},
    ...overrides,
  };
}
function makeRelease(overrides: Partial<OtaReleaseEntry> = {}): OtaReleaseEntry {
  return {
    datetime: 1795600000,
    filename: CHEETAH_ZIP,
    id: FULL_MD5,
    romtype: "OFFICIAL",
    size: 2246807571,
    url: `${CDN_BASE_URL}/cheetah/${CHEETAH_ZIP}`,
    version: "2.9",
    pre_incremental: "eng.axion.20260917",
    delta_filename: `${BUILD}-GMS-cheetah-delta.zip`,
    delta_id: DELTA_MD5,
    delta_size: 420000000,
    delta_url: `${CDN_BASE_URL}/cheetah/${BUILD}-GMS-cheetah-delta.zip`,
    ...overrides,
  };
}

describe("classifyCdnFile", () => {
  it("classifies full, delta, firmware, fastboot, and non-OTA archives", () => {
    for (const [name, type, flavor] of [
      [CHEETAH_ZIP, "full-ota", "GMS"], [`${BUILD}-CORE-lemonade.zip`, "full-ota", "GMS"],
      [`${BUILD}-PICO-Galaxian.zip`, "full-ota", "GMS"],
      [`${BUILD}-VANILLA-cheetah.zip`, "full-ota", "VANILLA"],
      [`uke/${BUILD}-GMS-uke-fastboot.zip`, "fastboot-updatepackage", "GMS"]] as const) {
      assert.deepEqual(classifyCdnFile(name), {
        type,
        flavor,
        version: "2.9",
      });
    }
    for (const [name, expectedType] of [
      [`${BUILD}-GMS-cheetah-delta.zip`, "delta-ota"],
      [`${BUILD}-GMS-cheetah-dev-delta.zip`, "dev-delta-ota"],
      ["cheetah-firmware-ota.zip", "firmware-ota"], ["cheetah-radio.zip", "firmware-ota"],
      ["radio-cheetah-g5300q.zip", "firmware-ota"], ["firmware-cheetah-delta.zip", "firmware-ota"],
      ["fw_cheetah-delta.zip", "firmware-ota"], ["cheetah-firmware-ota-delta.zip", "firmware-ota"],
      ["cheetah-2.9-img.zip", "fastboot-updatepackage"], ["cheetah-imgs.zip", "unknown"],
      [`${BUILD}-GMS-cheetah-target_files.zip`, "unknown"], ["axion-otatools.zip", "unknown"],
      ["-delta.zip", "unknown"], ["-img.zip", "unknown"]]) {
      assert.equal(classifyCdnFile(name).type, expectedType);
    }
    assert.deepEqual(classifyCdnFile("vendor-core-firmware.zip"), { type: "firmware-ota" });
    assert.deepEqual(classifyCdnFile("my-core-build-2.9-VANILLA-cheetah.zip"), { type: "unknown" });
    assert.deepEqual(
      classifyCdnFile("axion-2.9-core-20261126-OFFICIAL-VANILLA-cheetah-delta.zip"), {
        type: "delta-ota",
        flavor: "VANILLA",
        version: "2.9",
      });
    assert.deepEqual(
      classifyCdnFile("axion-2.9-core-20261126-OFFICIAL-cheetah-delta.zip"), {
        type: "delta-ota",
        version: "2.9",
      });
    assert.deepEqual(
      classifyCdnFile("axion-2.9-core-20261126-OFFICIAL-VANILLA-cheetah+1-delta.zip"), {
        type: "delta-ota",
        flavor: "VANILLA",
        version: "2.9",
      });
    for (const ambiguous of [
      "axion-2.9-core-20261126-BETA.1-VANILLA-cheetah-delta.zip",
      "axion-2.9-core-20261126-cheetah.v2-delta.zip",
      "axion-2.9-core-20261126-cheetah+1-delta.zip",
    ]) {
      assert.deepEqual(classifyCdnFile(ambiguous), {
        type: "delta-ota",
        version: "2.9",
      }, ambiguous);
    }
    assert.deepEqual(
      classifyCdnFile("axion-2.9-CORE-cheetah-delta.zip"), {
        type: "delta-ota",
        flavor: "GMS",
        version: "2.9",
      });
  });
  it("classifies known, slot, and compound images and rejects unknown stems", () => {
    for (const [name, partitionName] of [
      ["boot.img", "boot"], ["boot_a.img", "boot"], ["boot_ab.img", "boot"],
      ["vendor_boot.img", "vendor_boot"], ["init_boot.img", "init_boot"], ["dtbo.img", "dtbo"],
      ["super_empty.img", "super_empty"], ["recovery.img", "recovery"], ["vbmeta.img", "vbmeta"],
      ["vbmeta_a.img", "vbmeta"], ["vbmeta_system.img", "vbmeta_system"],
      ["vbmeta_product.img", "vbmeta_product"], ["vbmeta_product_b.img", "vbmeta_product"],
      ["system_other.img", "system_other"], ["cheetah/boot-20261126.img", "boot"]]) {
      assert.deepEqual(classifyCdnFile(name), {
        type: "partition-image",
        partitionName,
      });
    }
    for (const name of [
      "rubyx/boot29g.img", "twrp-3.7.0.img", "boot_custom.img", "cheetah.json", "boot.img.sha256",
      `${CHEETAH_ZIP}.md5`, "../boot.img", "cheetah/../../boot.img", "..\\boot.img",
      "/etc/boot.img", "boot.img?token=1", "boot.img#frag", "%2e%2e%2fboot.img",
      "__proto__.img", ".img", ""]) {
      assert.deepEqual(classifyCdnFile(name), { type: "unknown" });
    }
  });
});

describe("payload parsers", () => {
  it("parses official devices with natural sort, HTTPS checks, and prototype guard", () => {
    const dev = (codename: string, name: string, status: string, extra = {}) => ({
      codename,
      name,
      brand: "google",
      status,
      ...extra,
    });
    const parsed = parseOfficialDevicesPayload({
      devices: [
        dev("panther", "Pixel 7", "inactive"), dev("frankel", "Pixel 10", "active"),
        dev("oriole", "Pixel 6", "active", {
          guide: "http://insecure.example/guide.md",
          ota: {
            gms: `${CDN_BASE_URL}/OTA/GMS/oriole.json`,
            vanilla: "javascript:alert(1)",
          },
        }), dev("__proto__", "Polluted", "active"), null],
    });
    assert.deepEqual([parsed.map((item) => item.codename), parsed[0].guide, parsed[0].ota?.vanilla,
      parseOfficialDevicesPayload(null)],
    [["oriole", "frankel", "panther"], undefined, undefined, []]);
  });
  it("parses OTA JSON payloads and rejects non-full, wrong-flavor, and non-HTTPS rows", () => {
    const releases = parseOtaJsonPayload({
      response: [
        makeRelease({
          datetime: -10,
          id: SHA256_UPPER,
          size: Number.NaN,
          delta_url: "http://cdn.axionos.org/cheetah/insecure-delta.zip",
          delta_size: -50,
          firmware_url: `${CDN_BASE_URL}/cheetah/cheetah-firmware-ota.zip`,
          firmware_partitions: ["bootloader", "__proto__", "radio"],
        }),
        makeRelease({ url: "http://cdn.axionos.org/cheetah/insecure.zip" }),
        ...[`${BUILD}-VANILLA-cheetah.zip`, `${BUILD}-GMS-cheetah-delta.zip`,
          `${BUILD}-GMS-cheetah-fastboot.zip`, `${BUILD}-GMS-cheetah-firmware-ota.zip`,
          `${BUILD}-GMS-cheetah-target_files.zip`].map((filename) => makeRelease({ filename }))],
    }, "cheetah", "GMS");
    assert.deepEqual([releases.length, releases[0].id, releases[0].datetime, releases[0].delta_url,
      releases[0].firmware_partitions, parseOtaJsonPayload({ response: "bad" }, "cheetah", "GMS")],
    [1, SHA256_UPPER.toLowerCase(), 0, undefined, ["bootloader", "radio"], []]);
    const flagCases: Array<[unknown, boolean | undefined]> = [
      [0, false], ["false", false], ["FALSE", false], ["", false], [false, false],
      [true, true], [1, true], ["true", true], ["maybe", true],
      [undefined, undefined], [null, undefined],
    ];
    const parsedFlags = flagCases.map(([firmware_is_delta]) =>
      parseOtaJsonPayload({ response: [makeRelease({
        firmware_url: `${CDN_BASE_URL}/cheetah/fw-firmware-ota.zip`,
        firmware_id: FW_MD5,
        firmware_size: 80000000,
        firmware_is_delta: firmware_is_delta as boolean | undefined,
      })] }, "cheetah", "GMS")[0]);
    assert.deepEqual(
      parsedFlags.map((item) => item.firmware_is_delta),
      flagCases.map(([, expected]) => expected));
    const dev = makeLiveDevice();
    assert.deepEqual(
      [parsedFlags[0], parsedFlags[1], parsedFlags[3], parsedFlags[8]].map(
        (rel) => evaluateOtaMatch(dev, rel).hasFirmwareOta),
      [true, true, true, false]);
  });
  it("enforces CDN origin, relative subpaths, and strict date-first ordering", () => {
    const row = (name: string, url: string, date = "", checksum = "") => ({
      name,
      url,
      date,
      checksum,
    });
    const files = parseCdnDirectoryListing({
      files: [
        row("z.img", "2.9/boot.img", "2026-01-01", FULL_MD5.toUpperCase()),
        row("m.img", "CHEETAH/2.9/dtbo.img", ""),
        row("a.img", `${CDN_BASE_URL}/cheetah/vendor_boot.img`, "2026-12-01", "not-hex"),
        row("recovery.img", "https://evil.example/a.img"), row("../escape.img", "/cheetah/a.img"),
        row("bad.img", "http://cdn.axionos.org/a.img"), row("rel.img", "//evil.example/a.img")],
    }, "cheetah");
    assert.deepEqual(files.map((item) => [item.name, item.checksum, item.absoluteUrl]), [
      ["a.img", "", `${CDN_BASE_URL}/cheetah/vendor_boot.img`],
      ["z.img", FULL_MD5, `${CDN_BASE_URL}/cheetah/2.9/boot.img`],
      ["m.img", "", `${CDN_BASE_URL}/CHEETAH/2.9/dtbo.img`]]);
    assert.deepEqual(parseCdnDirectoryListing({ files: [] }, "../cheetah"), []);
  });
});

describe("evaluateOtaMatch", () => {
  it("selects eligible delta and gates delta firmware metadata and pre-incremental", () => {
    const fwRel = (extra: Partial<OtaReleaseEntry> = {}) => makeRelease({
      firmware_url: `${CDN_BASE_URL}/cheetah/fw-firmware-ota.zip`,
      firmware_id: FW_MD5,
      firmware_size: 80000000,
      ...extra,
    });
    const deltaFw = fwRel({ firmware_pre_incremental: "eng.axion.20260917" });
    const dev = makeLiveDevice({ installedReleaseType: "official" });
    const ok = evaluateOtaMatch(dev, deltaFw);
    assert.deepEqual([ok.eligibleForDelta, ok.recommendedType, ok.recommendedMd5, ok.hasFirmwareOta,
      ok.deltaSavingsBytes, evaluateOtaMatch(null, fwRel()).hasFirmwareOta,
      evaluateOtaMatch(dev, deltaFw, new Set([DELTA_MD5.toUpperCase()])).eligibleForDelta],
    [true, "delta-ota", DELTA_MD5, true, deltaFw.size - (deltaFw.delta_size ?? 0), true, false]);
    for (const [targetDev, targetRel] of [
      [null, deltaFw], [makeLiveDevice({ installedIncremental: "old" }), deltaFw],
      [makeLiveDevice({ installedFlavor: "VANILLA" }), deltaFw], [dev, fwRel({ firmware_size: 0 })],
      [makeLiveDevice({ installedBuildDateUtc: 1800000000 }), deltaFw],
      [dev, fwRel({ firmware_id: undefined })]] as const) {
      assert.equal(evaluateOtaMatch(targetDev, targetRel).hasFirmwareOta, false);
    }
  });
  it("blocks codename, release type, flavor, downgrade, unsafe URLs, and non-MD5", () => {
    const release = makeRelease();
    for (const patch of [
      { codename: "panther" }, { installedReleaseType: "UNOFFICIAL" },
      { installedIncremental: null }, { installedBuildDateUtc: 1800000000 }]) {
      assert.equal(evaluateOtaMatch(makeLiveDevice(patch), release).eligibleForDelta, false);
    }
    const custom = evaluateOtaMatch(makeLiveDevice({ installedVersion: "1.9" }),
      makeRelease({ filename: "axion-2.9-VANILLA-cheetah.zip" }));
    const nonAxion = evaluateOtaMatch(makeLiveDevice(),
      makeRelease({ filename: "my-core-build-2.9-VANILLA-cheetah.zip" }));
    const noFlavor = evaluateOtaMatch(makeLiveDevice({ installedFlavor: null }), release);
    const unsafe = evaluateOtaMatch(makeLiveDevice(), makeRelease({
      url: "javascript:alert(1)",
      id: SHA256_UPPER,
      delta_id: "not-a-hex-digest",
    }));
    const sha = evaluateOtaMatch(makeLiveDevice(), makeRelease({
      id: SHA256_UPPER,
      delta_id: SHA256_UPPER,
    }));
    assert.deepEqual([custom.isFlavorMismatch, custom.isMajorUpgrade, custom.eligibleForDelta,
      nonAxion.isFlavorMismatch, nonAxion.eligibleForDelta,
      noFlavor.isFlavorMismatch, noFlavor.eligibleForDelta, noFlavor.deltaReason,
      unsafe.deltaAvailable, unsafe.recommendedUrl, unsafe.fallbackFullUrl, unsafe.recommendedMd5,
      unsafe.fallbackFullMd5, sha.deltaAvailable, sha.recommendedMd5, sha.fallbackFullMd5],
    [true, true, false, false, false,
      false, false, "Installed variant could not be confirmed; using full update.",
      false, "", "", "", "", true, "", ""]);
  });
  it("formats plain-English deltaReason strings across eligibility states", () => {
    const release = makeRelease();
    const base = "eng.axion.20260917";
    assert.deepEqual([
      evaluateOtaMatch(null, release).deltaReason,
      evaluateOtaMatch(makeLiveDevice(), release).deltaReason,
      evaluateOtaMatch(makeLiveDevice({ installedIncremental: null }), release).deltaReason,
      evaluateOtaMatch(makeLiveDevice(), release, new Set([DELTA_MD5])).deltaReason,
      evaluateOtaMatch(makeLiveDevice({ codename: "panther" }), release).deltaReason,
      evaluateOtaMatch(makeLiveDevice({ installedIncremental: "old" }), release).deltaReason,
    ], [
      "Connect your phone in ADB mode to check the installed build.",
      `Installed build (${base}) matches required base (${base}).`,
      "Installed build could not be read; using full update.",
      "Delta update failed earlier on this phone; using full update.",
      "Connected phone does not match cheetah; using full update.",
      `Installed build (old) does not match required base (${base}); using full update.`,
    ]);
  });
  it("does not mis-capture release names matching flavor tokens as build flavor", () => {
    const missingFlavor = "Installed variant could not be confirmed; using full update.";
    const gmsDev = makeLiveDevice({ installedFlavor: "GMS" });
    const vanillaDev = makeLiveDevice({ installedFlavor: "VANILLA" });
    for (const [dev, filename] of [
      [gmsDev, "axion-2.9-core-20261126-OFFICIAL-cheetah-delta.zip"],
      [gmsDev, "axion-2.9-core-20261126-BETA-VANILLA-cheetah.zip"],
      [vanillaDev, "axion-2.9-core-20261126-BETA-VANILLA-cheetah.zip"],
      [gmsDev, "axion-2.9-core-20261126-BETA.1-VANILLA-cheetah.zip"],
      [vanillaDev, "axion-2.9-core-20261126-BETA.1-VANILLA-cheetah.zip"],
      [gmsDev, "axion-2.9-core-20261126-cheetah.v2-delta.zip"],
      [vanillaDev, "axion-2.9-core-20261126-cheetah.v2-delta.zip"],
      [gmsDev, "axion-2.9-core-20261126-cheetah+1-delta.zip"],
      [vanillaDev, "axion-2.9-core-20261126-cheetah+1-delta.zip"],
      [gmsDev, "axion-2.9-core-20261126.1-cheetah.zip"],
      [gmsDev, "axion-2.9-core-20261126+1-cheetah.zip"],
      [gmsDev, "axion-2.9-core-20261126-cheetah.zip"],
    ] as const) {
      const result = evaluateOtaMatch(dev, makeRelease({ filename }));
      assert.deepEqual(
        [result.eligibleForDelta, result.isFlavorMismatch, result.deltaReason],
        [false, false, missingFlavor],
        filename,
      );
    }
  });
});
