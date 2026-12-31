// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import type { PackageArtifactType } from "./types";
import {
  classifyLocalFilename,
  inspectZipPackage,
  readZipDirectory,
  readZipEntryBlob,
  readZipEntryBytes,
} from "./zipReader";

const textEncoder = new TextEncoder();

interface SyntheticZipEntry {
  filename: string;
  content: Uint8Array;
  deflate: boolean;
}

function zipEntry(
  filename: string,
  data: string | Uint8Array,
  deflate = false,
): SyntheticZipEntry {
  return {
    filename,
    content: typeof data === "string" ? textEncoder.encode(data) : data,
    deflate,
  };
}

function encodeSyntheticEntry(
  entry: SyntheticZipEntry,
  offset: number,
): [Uint8Array, Uint8Array, Uint8Array] {
  const nameBytes = textEncoder.encode(entry.filename);
  const method = entry.deflate ? 8 : 0;
  const payload = entry.deflate ? new Uint8Array(deflateRawSync(entry.content)) : entry.content;
  const entryCrc = crc32(entry.content);
  const localHeader = new Uint8Array(30 + nameBytes.length);
  const localView = new DataView(localHeader.buffer);
  localView.setUint32(0, 0x04034b50, true);
  localView.setUint16(8, method, true);
  localView.setUint32(14, entryCrc, true);
  localView.setUint32(18, payload.length, true);
  localView.setUint32(22, entry.content.length, true);
  localView.setUint16(26, nameBytes.length, true);
  localHeader.set(nameBytes, 30);
  const centralHeader = new Uint8Array(46 + nameBytes.length);
  const centralView = new DataView(centralHeader.buffer);
  centralView.setUint32(0, 0x02014b50, true);
  centralView.setUint16(10, method, true);
  centralView.setUint32(16, entryCrc, true);
  centralView.setUint32(20, payload.length, true);
  centralView.setUint32(24, entry.content.length, true);
  centralView.setUint16(28, nameBytes.length, true);
  centralView.setUint32(42, offset, true);
  centralHeader.set(nameBytes, 46);
  return [localHeader, payload, centralHeader];
}

function buildSyntheticZip(entries: SyntheticZipEntry[]): Blob {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const [localHeader, payload, centralHeader] = encodeSyntheticEntry(entry, offset);
    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    offset += localHeader.length + payload.length;
  }
  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralDirSize, true);
  eocdView.setUint32(16, offset, true);
  return new Blob([...localParts, ...centralParts, eocd].map((part) => new Uint8Array(part)));
}

function expectClassified(
  filename: string,
  type: PackageArtifactType,
  partitionName?: string,
): void {
  const actual = classifyLocalFilename(filename);
  assert.equal(actual.type, type);
  assert.equal(actual.partitionName, partitionName);
}

describe("zipReader package inspection and filename classification", () => {
  it("inspects a full AB OTA archive and re-exports zipParser helpers", async () => {
    const metadataText =
      "ota-type=AB\npre-device=panther|cheetah\n" +
      "post-build-incremental=eng.20260401\npost-timestamp=1775000000\n";
    const payloadBytes = new Uint8Array([0x43, 0x72, 0x41, 0x55, 0, 0, 0, 2]);
    const zipBlob = buildSyntheticZip([
      zipEntry("META-INF/", new Uint8Array(0)),
      zipEntry("META-INF/com/android/metadata", metadataText, true),
      zipEntry("payload_properties.txt", "FILE_HASH=abc123\r\nFILE_SIZE=128\r\n", true),
      zipEntry("payload.bin", payloadBytes),
    ]);
    const directory = await readZipDirectory(zipBlob);
    assert.equal(directory.length, 4);
    const payloadEntry = directory.find((entry) => entry.filename === "payload.bin");
    assert.ok(payloadEntry);
    const payloadBlob = await readZipEntryBlob(zipBlob, payloadEntry);
    assert.deepEqual(new Uint8Array(await payloadBlob.arrayBuffer()), payloadBytes);
    assert.deepEqual(await readZipEntryBytes(zipBlob, payloadEntry), payloadBytes);
    const inspected = await inspectZipPackage(zipBlob);
    assert.equal(inspected.otaType, "AB");
    assert.deepEqual(inspected.preDevice, ["panther", "cheetah"]);
    assert.equal(inspected.preBuildIncremental, null);
    assert.equal(inspected.postBuildIncremental, "eng.20260401");
    assert.equal(inspected.postTimestamp, 1775000000);
    assert.equal(inspected.hasPayloadBin, true);
    assert.deepEqual(inspected.payloadProperties, ["FILE_HASH=abc123", "FILE_SIZE=128"]);
    assert.equal(inspected.hasFastbootInfo, false);
  });

  it("inspects delta and BLOCK OTA metadata with CRLF, colon pre-device, and magic", async () => {
    const metadataText = [
      "# delta metadata",
      "ota-type=block",
      "pre-device=panther:cheetah, panther",
      "pre-build-incremental=eng.20260301",
      "post-build-incremental=eng.20260401",
      "post-timestamp=1775000000abc",
    ].join("\r\n");
    const zipBlob = buildSyntheticZip([
      zipEntry("META-INF\\com\\android\\metadata", metadataText, true),
      zipEntry("payload.bin", "NOT_CRAU_PAYLOAD"),
    ]);
    const inspected = await inspectZipPackage(zipBlob);
    assert.equal(inspected.otaType, "BLOCK");
    assert.deepEqual(inspected.preDevice, ["panther", "cheetah"]);
    assert.equal(inspected.preBuildIncremental, "eng.20260301");
    assert.equal(inspected.postBuildIncremental, "eng.20260401");
    assert.equal(inspected.postTimestamp, null);
    assert.equal(inspected.hasPayloadBin, false);
    const colonAndUnsafeZip = buildSyntheticZip([
      zipEntry(
        "META-INF/com/android/metadata",
        "pre-device=panther:cheetah\npost-timestamp=9007199254740992\n",
      ),
      zipEntry("payload.bin", new Uint8Array([0x43, 0x72, 0x41])),
    ]);
    const edgeInspected = await inspectZipPackage(colonAndUnsafeZip);
    assert.deepEqual(edgeInspected.preDevice, ["panther", "cheetah"]);
    assert.equal(edgeInspected.postTimestamp, null);
    assert.equal(edgeInspected.hasPayloadBin, false);
    const deflatedMagicZip = buildSyntheticZip([
      zipEntry("payload.bin", new Uint8Array([0x43, 0x72, 0x41, 0x55, 0, 0, 0, 2]), true),
    ]);
    assert.equal((await inspectZipPackage(deflatedMagicZip)).hasPayloadBin, true);
  });

  it("inspects a fastboot image package with android-info, fastboot-info, and images", async () => {
    const fastbootInfo =
      "# Fastboot update plan\r\nversion 1\r\nflash boot\r\n" +
      "flash vendor_boot vendor_boot.img\r\nreboot fastboot\r\n";
    const androidInfo =
      "require board=panther|cheetah\r\n" +
      "require-for-product:Cheetah version-bootloader=cloudripper-2.0\r\n" +
      "reject version-baseband=bad-modem\r\n";
    const zipBlob = buildSyntheticZip([
      zipEntry("fastboot-info.txt", fastbootInfo, true),
      zipEntry("android-info.txt", androidInfo),
      zipEntry("super_empty.img", new Uint8Array([1, 2, 3, 4])),
      zipEntry("boot.img", new Uint8Array([5, 6, 7, 8])),
      zipEntry("images\\vendor_boot.img", new Uint8Array([9, 10]), true),
    ]);
    const inspected = await inspectZipPackage(zipBlob);
    assert.equal(inspected.hasFastbootInfo, true);
    assert.deepEqual(inspected.fastbootInfoCommands, [
      "version 1", "flash boot", "flash vendor_boot vendor_boot.img", "reboot fastboot",
    ]);
    assert.deepEqual(inspected.androidInfoRequirements, {
      product: ["panther", "cheetah"],
      "require-for-product:cheetah:version-bootloader": ["cloudripper-2.0"],
      "reject:version-baseband": ["bad-modem"],
    });
    assert.deepEqual(inspected.imageEntries, [
      "super_empty.img", "boot.img", "images/vendor_boot.img",
    ]);
  });

  it("ignores prototype keys in OTA metadata and android-info entries", async () => {
    const metadataText =
      "__proto__=polluted\nconstructor=bad\nprototype=bad\n" +
      "pre-device=__proto__|constructor|prototype|panther\nota-type=AB\n";
    const zipBlob = buildSyntheticZip([
      zipEntry("META-INF/com/android/metadata", metadataText),
      zipEntry("android-info.txt", "require __proto__=bad\nrequire board=panther\n"),
    ]);
    const inspected = await inspectZipPackage(zipBlob);
    assert.deepEqual(inspected.preDevice, ["panther"]);
    assert.equal(inspected.otaType, "AB");
    assert.deepEqual(inspected.androidInfoRequirements, { product: ["panther"] });
  });

  it("enforces metadata byte and entry path length boundaries", async () => {
    const prefix = "ota-type=AB\npre-device=panther\n";
    const exactMetadata = prefix + "#".repeat(1024 * 1024 - prefix.length);
    const exactZip = buildSyntheticZip([
      zipEntry("META-INF/com/android/metadata", exactMetadata, true),
    ]);
    const exactInspected = await inspectZipPackage(exactZip);
    assert.equal(exactInspected.otaType, "AB");
    assert.deepEqual(exactInspected.preDevice, ["panther"]);
    const oversizedBytes = new Uint8Array(1024 * 1024 + 1);
    oversizedBytes.set([0x43, 0x72, 0x41, 0x55], 0);
    for (const filename of [
      "META-INF/com/android/metadata", "fastboot-info.txt",
      "android-info.txt", "payload_properties.txt",
    ]) {
      const zipBlob = buildSyntheticZip([zipEntry(filename, oversizedBytes, true)]);
      await assert.rejects(() => inspectZipPackage(zipBlob), /maxBytes/i);
    }
    const deflatedZip = buildSyntheticZip([zipEntry("payload.bin", oversizedBytes, true)]);
    assert.equal((await inspectZipPackage(deflatedZip)).hasPayloadBin, false);
    const maxPath = `${"a".repeat(4092)}.img`;
    const maxPathZip = buildSyntheticZip([zipEntry(maxPath, new Uint8Array([1]))]);
    assert.deepEqual((await inspectZipPackage(maxPathZip)).imageEntries, [maxPath]);
    const overPathZip = buildSyntheticZip([
      zipEntry(`${"a".repeat(4093)}.img`, new Uint8Array([1])),
    ]);
    await assert.rejects(() => inspectZipPackage(overPathZip), /Unsafe ZIP entry path/);
  });

  it("rejects traversal, absolute, non-empty directory, and duplicate entry paths", async () => {
    const unsafePaths = [
      "../boot.img", "images/../../boot.img", "/boot.img", "\\boot.img",
      "C:/boot.img", "images//boot.img", "./boot.img", "bad\0.img",
    ];
    for (const unsafePath of unsafePaths) {
      const zipBlob = buildSyntheticZip([zipEntry(unsafePath, new Uint8Array([1]))]);
      await assert.rejects(() => inspectZipPackage(zipBlob), /Unsafe ZIP entry path/);
    }
    const dataDirectoryZip = buildSyntheticZip([zipEntry("META-INF/", new Uint8Array([1]))]);
    await assert.rejects(() => inspectZipPackage(dataDirectoryZip), /Directory ZIP entry/);
    const duplicateZip = buildSyntheticZip([
      zipEntry("images/boot.img", new Uint8Array([1])),
      zipEntry("images\\boot.img", new Uint8Array([2])),
    ]);
    await assert.rejects(() => inspectZipPackage(duplicateZip), /Duplicate ZIP entry path/);
  });

  it("classifies OTA, delta, firmware, and fastboot zip filenames", () => {
    const otaPrefix = "axion-2.0-NIGHTLY-20260401-OFFICIAL-GMS-panther";
    const cases: readonly [string, PackageArtifactType][] = [
      [`${otaPrefix}-dev-delta.zip`, "dev-delta-ota"],
      [`${otaPrefix}-delta.zip`, "delta-ota"],
      ["axion-2.0-panther-delta (1).zip", "delta-ota"],
      ["axion-2.0-panther-dev-delta (2).zip", "dev-delta-ota"],
      [`${otaPrefix}-firmware-ota.zip`, "firmware-ota"],
      ["axion-2.0-panther-firmware-dev-delta.zip", "firmware-ota"],
      ["firmware-cheetah.zip", "firmware-ota"],
      ["fw_cheetah.zip", "firmware-ota"],
      ["radio-cheetah-g5300q.zip", "firmware-ota"],
      ["cheetah-firmware.zip", "firmware-ota"],
      ["cheetah-radio.zip", "firmware-ota"],
      [`${otaPrefix}.zip`, "full-ota"],
      [`${otaPrefix} (1).zip`, "full-ota"],
      ["axion-2.0-panther-img.zip", "fastboot-updatepackage"],
      ["axion-2.0-panther-img-20260401.zip", "fastboot-updatepackage"],
      ["axion-2.0-panther-fastboot.zip", "fastboot-updatepackage"],
      ["axion-2.0-panther-fastboot-20260401.zip", "fastboot-updatepackage"],
      ["image-cheetah-ap3a.241005.015.zip", "fastboot-updatepackage"],
    ];
    for (const [filename, expectedType] of cases) {
      expectClassified(filename, expectedType);
    }
  });

  it("classifies partition images with slot, copy, and factory suffixes", () => {
    const cases: readonly [string, string][] = [
      ["vendor_boot.img", "vendor_boot"], ["vendor_boot_b.img", "vendor_boot"],
      ["boot_a.img", "boot"], ["boot_ab.img", "boot"],
      ["super_empty (1).img", "super_empty"], ["vbmeta_product.img", "vbmeta_product"],
      ["vbmeta_product_b.img", "vbmeta_product"], ["system_other.img", "system_other"],
      ["bootloader-cheetah-1.0.img", "bootloader"], ["radio-cheetah-g5300q.img", "radio"],
      ["axion-2.0-panther-dtbo.img", "dtbo"], ["axion-2.0-boot_a.img", "boot"],
      ["images\\init_boot.img", "init_boot"],
    ];
    for (const [filename, partitionName] of cases) {
      expectClassified(filename, "partition-image", partitionName);
    }
  });

  it("rejects unknown, non-OTA, traversal, and reserved local filenames", () => {
    const otaPrefix = "axion-2.0-NIGHTLY-20260401-OFFICIAL-GMS-panther";
    for (const filename of [
      "twrp-3.7.0.img", "boot;rm.img", "axion-otatools.zip",
      "axion-2.0-panther-target_files.zip", `${otaPrefix}-symbols.zip`,
      "-delta.zip", "-dev-delta.zip", "-fastboot.zip", "-img.zip", "image-.zip", "firmware-.zip",
      "../boot.img", "/etc/boot.img", "C:\\temp\\boot.img", "%2e%2e%2fboot.img",
      "__proto__.img", "constructor.img", "prototype.img", ".img", "notes.zip",
    ]) {
      expectClassified(filename, "unknown");
    }
  });
});
