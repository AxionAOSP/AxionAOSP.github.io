// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32 } from "node:zlib";
import type { LocalPackageSelection, ZipOtaMetadata } from "@/lib/flasher/types";
import {
  getPackagesSignature,
  inspectIncomingFiles,
  inspectSingleFile,
  mergePackageSelections,
  refineZipArtifactType,
  sanitizePartitionName,
  UNSUPPORTED_EXT_ERROR,
  updatePartitionSelection,
} from "./localPackageHelpers";

type ZipEntryInput = readonly [string, string | Uint8Array];

interface ZipEntryParts {
  local: Uint8Array;
  body: Uint8Array;
  central: Uint8Array;
}

const textEncoder = new TextEncoder();
const CRAU_MAGIC = new Uint8Array([0x43, 0x72, 0x41, 0x55, 0, 0, 0, 2]);

function buildZipEntry(
  entryName: string,
  raw: string | Uint8Array,
  offset: number,
): ZipEntryParts {
  const nameBytes = textEncoder.encode(entryName);
  const body = typeof raw === "string" ? textEncoder.encode(raw) : raw;
  const local = new Uint8Array(30 + nameBytes.length);
  const central = new Uint8Array(46 + nameBytes.length);
  const localView = new DataView(local.buffer);
  const centralView = new DataView(central.buffer);
  const checksum = crc32(body);

  localView.setUint32(0, 0x04034b50, true);
  centralView.setUint32(0, 0x02014b50, true);
  localView.setUint32(14, checksum, true);
  centralView.setUint32(16, checksum, true);
  localView.setUint32(18, body.length, true);
  centralView.setUint32(20, body.length, true);
  localView.setUint32(22, body.length, true);
  centralView.setUint32(24, body.length, true);
  localView.setUint16(26, nameBytes.length, true);
  centralView.setUint16(28, nameBytes.length, true);
  centralView.setUint32(42, offset, true);
  local.set(nameBytes, 30);
  central.set(nameBytes, 46);

  return { local, body, central };
}

function makeZipFile(name: string, entries: readonly ZipEntryInput[]): File {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const [entryName, raw] of entries) {
    const built = buildZipEntry(entryName, raw, offset);
    locals.push(built.local, built.body);
    centrals.push(built.central);
    offset += built.local.length + built.body.length;
  }

  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);

  const parts = [...locals, ...centrals, eocd].map((part) => new Uint8Array(part));
  return new File(parts, name);
}

function makeBinaryFile(name: string, size = 64): File {
  return new File(size > 0 ? [new Uint8Array(size)] : [], name);
}

function makeBaseMetadata(overrides: Partial<ZipOtaMetadata> = {}): ZipOtaMetadata {
  return {
    preDevice: [],
    preBuildIncremental: null,
    postBuildIncremental: null,
    postTimestamp: null,
    otaType: null,
    hasPayloadBin: false,
    payloadProperties: [],
    hasFastbootInfo: false,
    fastbootInfoCommands: [],
    androidInfoRequirements: {},
    imageEntries: [],
    ...overrides,
  };
}

describe("localPackageHelpers", () => {
  it("sanitizes partition names and rejects prototype keys", () => {
    assert.equal(sanitizePartitionName("vendor_boot!! "), "vendor_boot");
    assert.equal(sanitizePartitionName("-w"), "w");
    assert.equal(sanitizePartitionName("--reboot"), "reboot");
    assert.equal(sanitizePartitionName("---"), "");
    assert.equal(sanitizePartitionName("boot-a_1"), "boot-a_1");
    assert.equal(sanitizePartitionName("__proto__"), "");
    assert.equal(sanitizePartitionName("__Proto__"), "");
    assert.equal(sanitizePartitionName("constructor"), "");
    assert.equal(sanitizePartitionName("CONSTRUCTOR"), "");
    assert.equal(sanitizePartitionName("prototype"), "");
  });

  it("refines ZIP artifact types for fastboot, legacy fastboot, delta, and full OTA", () => {
    const fastbootInfoMeta = makeBaseMetadata({ hasFastbootInfo: true });
    assert.equal(refineZipArtifactType("unknown", fastbootInfoMeta), "fastboot-updatepackage");

    const legacyFastbootMeta = makeBaseMetadata({
      androidInfoRequirements: { board: ["cheetah"] },
      imageEntries: ["boot.img", "system.img"],
    });
    assert.equal(refineZipArtifactType("unknown", legacyFastbootMeta), "fastboot-updatepackage");

    const payloadWithAndroidInfo = makeBaseMetadata({
      hasPayloadBin: true,
      androidInfoRequirements: { board: ["cheetah"] },
      imageEntries: ["boot.img"],
    });
    assert.equal(refineZipArtifactType("unknown", payloadWithAndroidInfo), "full-ota");

    const deltaMeta = makeBaseMetadata({
      hasPayloadBin: true,
      preBuildIncremental: "eng.1",
    });
    assert.equal(refineZipArtifactType("full-ota", deltaMeta), "delta-ota");
    assert.equal(refineZipArtifactType("unknown", deltaMeta), "delta-ota");
    assert.equal(refineZipArtifactType("fastboot-updatepackage", deltaMeta), "delta-ota");
    assert.equal(refineZipArtifactType("firmware-ota", deltaMeta), "firmware-ota");
    assert.equal(refineZipArtifactType("delta-ota", deltaMeta), "delta-ota");
    assert.equal(refineZipArtifactType("dev-delta-ota", deltaMeta), "dev-delta-ota");

    const fullPayloadMeta = makeBaseMetadata({ hasPayloadBin: true });
    assert.equal(refineZipArtifactType("fastboot-updatepackage", fullPayloadMeta), "full-ota");
  });

  it("refines fastboot-named payload.bin OTA archives to full-ota or delta-ota", async () => {
    const fullZip = makeZipFile("image-ota-cheetah.zip", [
      ["META-INF/com/android/metadata", "pre-device=cheetah\nota-type=AB\n"],
      ["payload.bin", CRAU_MAGIC],
    ]);
    const deltaZip = makeZipFile("image-ota-cheetah-inc.zip", [
      ["META-INF/com/android/metadata", "ota-type=AB\npre-build-incremental=eng.1\n"],
      ["payload.bin", CRAU_MAGIC],
    ]);

    const [additions, errors] = await inspectIncomingFiles([fullZip, deltaZip], () => false);

    assert.deepEqual(errors, []);
    assert.equal(additions.length, 2);
    assert.equal(additions[0]?.type, "full-ota");
    assert.equal(additions[1]?.type, "delta-ota");
  });

  it("inspects OTA, fastboot-info, and legacy fastboot ZIP archives", async () => {
    const otaZip = makeZipFile("axion-ota.zip", [
      [
        "META-INF/com/android/metadata",
        "pre-device=cheetah\nota-type=AB\npost-build-incremental=eng.20260401\n",
      ],
      ["payload.bin", CRAU_MAGIC],
    ]);
    const deltaZip = makeZipFile("update.zip", [
      ["META-INF/com/android/metadata", "ota-type=AB\npre-build-incremental=eng.1\n"],
      ["payload.bin", CRAU_MAGIC],
    ]);
    const fastbootZip = makeZipFile("factory.zip", [
      ["fastboot-info.txt", "flash boot\nreboot fastboot\n"],
      ["android-info.txt", "require board=cheetah\n"],
      ["boot.img", new Uint8Array(16)],
    ]);
    const legacyZip = makeZipFile("factory-images.zip", [
      ["android-info.txt", "require board=panther\n"],
      ["boot.img", new Uint8Array(16)],
      ["system.img", new Uint8Array(16)],
    ]);

    const [additions, errors] = await inspectIncomingFiles(
      [otaZip, deltaZip, fastbootZip, legacyZip],
      () => false,
    );

    assert.deepEqual(errors, []);
    assert.equal(additions.length, 4);
    assert.equal(additions[0]?.type, "full-ota");
    assert.equal(additions[0]?.metadata?.hasPayloadBin, true);
    assert.deepEqual(additions[0]?.metadata?.preDevice, ["cheetah"]);
    assert.equal(additions[1]?.type, "delta-ota");
    assert.equal(additions[2]?.type, "fastboot-updatepackage");
    assert.equal(additions[2]?.metadata?.hasFastbootInfo, true);
    assert.equal(additions[3]?.type, "fastboot-updatepackage");
    assert.equal(additions[3]?.metadata?.hasFastbootInfo, false);
    assert.deepEqual(additions[3]?.metadata?.imageEntries, ["boot.img", "system.img"]);
  });

  it("sanitizes image partition names and blocks path-separator fallbacks", async () => {
    const files = [
      makeBinaryFile("boot.img"),
      makeBinaryFile("-w.img"),
      makeBinaryFile("--reboot.img"),
      makeBinaryFile("__proto__.img"),
      makeBinaryFile("constructor.img"),
      makeBinaryFile("prototype.img"),
      makeBinaryFile("../boot.img"),
      makeBinaryFile("..\\boot.img"),
      makeBinaryFile("dir\\custom.img"),
      makeBinaryFile("dir/custom.img"),
      makeBinaryFile("..%2fboot.img"),
      makeBinaryFile("..boot.img"),
      makeBinaryFile("C:boot.img"),
      makeBinaryFile("boot:stream.img"),
    ];

    const [additions, errors] = await inspectIncomingFiles(files, () => false);

    assert.deepEqual(errors, []);
    assert.deepEqual(
      additions.map((entry) => entry.partitionName),
      ["boot", "w", "reboot", "", "", "", "", "", "", "", "", "", "", ""],
    );
  });

  it("rejects unsupported extensions, unsafe names, empty files, and malformed ZIPs", async () => {
    const [emptyAdded, emptyErrors] = await inspectIncomingFiles([], () => false);
    assert.deepEqual(emptyAdded, []);
    assert.deepEqual(emptyErrors, []);

    const [noneAdded, unsupportedOnly] = await inspectIncomingFiles(
      [new File(["hello"], "notes.txt")],
      () => false,
    );
    assert.deepEqual(noneAdded, []);
    assert.deepEqual(unsupportedOnly, [UNSUPPORTED_EXT_ERROR]);

    const additions: LocalPackageSelection[] = [];
    const errors: string[] = [];
    await inspectSingleFile(new File(["hi"], "readme.md"), additions, errors);
    await inspectSingleFile(makeBinaryFile("boot\u0000.img"), additions, errors);
    await inspectSingleFile(makeBinaryFile("boot.img\n"), additions, errors);
    await inspectSingleFile(makeBinaryFile("\r\nboot.img"), additions, errors);
    await inspectSingleFile(makeBinaryFile(".zip"), additions, errors);
    await inspectSingleFile(makeBinaryFile("dir/.zip"), additions, errors);
    await inspectSingleFile(makeBinaryFile("zero.img", 0), additions, errors);
    await inspectSingleFile(new File(["bad-zip-bytes"], "broken.zip"), additions, errors);

    assert.deepEqual(additions, []);
    assert.equal(errors.length, 8);
    assert.ok(errors[0]?.includes(UNSUPPORTED_EXT_ERROR));
    assert.ok(errors[1]?.includes(UNSUPPORTED_EXT_ERROR));
    assert.ok(errors[2]?.includes(UNSUPPORTED_EXT_ERROR));
    assert.ok(errors[3]?.includes(UNSUPPORTED_EXT_ERROR));
    assert.ok(errors[4]?.includes(UNSUPPORTED_EXT_ERROR));
    assert.ok(errors[5]?.includes(UNSUPPORTED_EXT_ERROR));
    assert.ok(errors[6]?.includes("File is empty"));
    assert.ok(errors[7]?.startsWith("broken.zip:"));
  });

  it("stops inspecting incoming files when pre-cancelled or cancelled mid-batch", async () => {
    const [preAdded, preErrors] = await inspectIncomingFiles(
      [new File(["hello"], "notes.txt")],
      () => true,
    );
    assert.deepEqual(preAdded, []);
    assert.deepEqual(preErrors, []);

    let cancelled = false;
    const firstFile = makeBinaryFile("boot.img");
    Object.defineProperty(firstFile, "size", {
      get() {
        cancelled = true;
        return 64;
      },
    });
    const files = [firstFile, makeBinaryFile("dtbo.img")];

    const [additions, errors] = await inspectIncomingFiles(files, () => cancelled);

    assert.deepEqual(errors, []);
    assert.equal(additions.length, 1);
    assert.equal(additions[0]?.file.name, "boot.img");
  });

  it("returns immediately from inspectSingleFile when pre-cancelled", async () => {
    const otaZip = makeZipFile("axion-ota.zip", [["payload.bin", CRAU_MAGIC]]);
    let sliceCalled = false;
    otaZip.slice = () => {
      sliceCalled = true;
      throw new Error("slice should not be called when cancelled");
    };

    const additions: LocalPackageSelection[] = [];
    const errors: string[] = [];
    await inspectSingleFile(makeBinaryFile("boot.img"), additions, errors, () => true);
    await inspectSingleFile(new File(["hi"], "notes.txt"), additions, errors, () => true);
    await inspectSingleFile(makeBinaryFile("zero.img", 0), additions, errors, () => true);
    await inspectSingleFile(otaZip, additions, errors, () => true);

    assert.equal(sliceCalled, false);
    assert.deepEqual(additions, []);
    assert.deepEqual(errors, []);
  });

  it("drops results when cancelled during an in-flight ZIP inspection", async () => {
    const otaZip = makeZipFile("axion-ota.zip", [["payload.bin", CRAU_MAGIC]]);
    let cancelled = false;
    const origSlice = otaZip.slice.bind(otaZip);
    otaZip.slice = (...args) => {
      cancelled = true;
      return origSlice(...args);
    };

    const [additions, errors] = await inspectIncomingFiles([otaZip], () => cancelled);

    assert.equal(cancelled, true);
    assert.deepEqual(additions, []);
    assert.deepEqual(errors, []);
  });

  it("merges selections with case-insensitive deduplication and updates partitions", () => {
    const initial: LocalPackageSelection[] = [
      { file: makeBinaryFile("boot.img", 1024), type: "partition-image", partitionName: "boot" },
      { file: makeBinaryFile("dtbo.img", 512), type: "partition-image", partitionName: "dtbo" },
    ];
    const replacement: LocalPackageSelection = {
      file: makeBinaryFile("BOOT.IMG", 4096),
      type: "partition-image",
      partitionName: "boot",
    };
    const extra: LocalPackageSelection = {
      file: makeBinaryFile("init_boot.img", 2048),
      type: "partition-image",
      partitionName: "init_boot",
    };

    const merged = mergePackageSelections(initial, [replacement, extra]);
    assert.equal(merged.length, 3);
    assert.equal(merged[0]?.file.name, "BOOT.IMG");
    assert.equal(merged[0]?.file.size, 4096);
    assert.equal(merged[2]?.file.name, "init_boot.img");
    assert.equal(initial.length, 2);

    const updated = updatePartitionSelection(merged, "BOOT.IMG", "vendor_boot!!");
    assert.equal(updated[0]?.partitionName, "vendor_boot");
    assert.equal(updated[1]?.partitionName, "dtbo");

    const cleared = updatePartitionSelection(updated, "BOOT.IMG", "__proto__");
    assert.equal(cleared[0]?.partitionName, "");

    assert.equal(
      getPackagesSignature(initial),
      "boot.img:1024:partition-image\0dtbo.img:512:partition-image",
    );
  });
});
