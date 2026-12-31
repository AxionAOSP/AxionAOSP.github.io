// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FastbootInfoTask } from "./fastbootMetadata";
import {
  MAX_FASTBOOT_DEFLATE_BYTES,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  assertSafePartition,
  buildFallbackTasks,
  checkAndroidInfoRequirements,
  findPackageEntry,
  indexPackageEntries,
  prepareActiveFastbootTasks,
  resolveEntryExtractionLimit,
  resolveSlotPolicy,
  validateFastbootTasks,
} from "./runnerFastbootPlan";
import type { LiveDeviceInfo } from "./types";
import type { ZipEntryRecord } from "./zipReader";

function makeEntry(
  filename: string,
  size = 16,
  compressionMethod = 0,
): ZipEntryRecord {
  return {
    filename,
    compressionMethod,
    compressedSize: size,
    uncompressedSize: size,
    crc32: 0,
    localHeaderOffset: 0,
  };
}

function makeDeviceInfo(overrides: Partial<LiveDeviceInfo> = {}): LiveDeviceInfo {
  return {
    mode: "fastboot",
    serial: "TEST001",
    product: "cheetah",
    codename: "cheetah",
    maxDownloadSize: 256 * 1024 * 1024,
    slotCount: 2,
    currentSlot: "a",
    isUserspace: false,
    hasDynamicPartitions: true,
    superPartitionName: "super",
    rawProperties: {},
    ...overrides,
  } as LiveDeviceInfo;
}

function makeFlashTask(
  partition: string,
  opts: {
    filename?: string;
    slotOther?: boolean;
    ifWipe?: boolean;
  } = {},
): Extract<FastbootInfoTask, { kind: "flash" }> {
  return {
    kind: "flash",
    partition,
    filename: opts.filename ?? `${partition}.img`,
    slotOther: opts.slotOther ?? false,
    applyVbmeta: false,
    ifWipe: opts.ifWipe ?? false,
  };
}

function makeVarReader(vars: Record<string, string>) {
  const queries: string[] = [];
  const readVar = async (name: string): Promise<string | null> => {
    queries.push(name);
    return Object.hasOwn(vars, name) ? vars[name] : null;
  };
  return { readVar, queries };
}

describe("runnerFastbootPlan", () => {
  it("validates android-info rules, wildcards, caching, and prototype keys", async () => {
    const { readVar, queries } = makeVarReader({
      product: "cheetah",
      "version-bootloader": "cloudripper-14.2",
      "version-baseband": "g5300-ok",
      "has-slot:vendor": "yes",
    });
    const requirements = Object.assign(Object.create(null), {
      board: ["cheetah", "panther"],
      "REQUIRE-FOR-PRODUCT:Cheetah:version-bootloader": ["cloudripper-14.*"],
      "require-for-product:panther:version-bootloader": ["other-1.0"],
      "REJECT:version-baseband": ["g5300-bad*"],
      "partition-exists": ["vendor"],
      constructor: ["ignored"],
      prototype: ["ignored"],
    }) as Record<string, string[]>;
    await checkAndroidInfoRequirements(requirements, readVar);
    assert.equal(queries.filter((name) => name === "product").length, 1);
  });

  it("rejects mismatches, wildcard rejects, missing reject vars, and blank products", async () => {
    const { readVar } = makeVarReader({
      product: "cheetah",
      "version-baseband": "g5300-bad-rev2",
    });
    await assert.rejects(
      checkAndroidInfoRequirements({ board: ["husky"] }, readVar),
      /mismatch for product/,
    );
    await assert.rejects(
      checkAndroidInfoRequirements({ "REJECT:version-baseband": ["g5300-bad*"] }, readVar),
      /rejects version-baseband/,
    );
    await assert.rejects(
      checkAndroidInfoRequirements({ "reject:version-bootloader": [""] }, readVar),
      /cannot verify reject rule for missing version-bootloader/,
    );
    await assert.rejects(
      checkAndroidInfoRequirements({ "reject:version-baseband": [] }, readVar),
      /unsatisfiable reject rule/,
    );
    await assert.rejects(
      checkAndroidInfoRequirements({ "partition-exists": ["vendor"] }, readVar),
      /missing partition "vendor"/,
    );
    await assert.rejects(
      checkAndroidInfoRequirements({ product: [] }, readVar),
      /unsatisfiable requirement/,
    );
    const emptyReader = makeVarReader({}).readVar;
    await assert.rejects(
      checkAndroidInfoRequirements(
        { "require-for-product: :version-bootloader": ["1.0"] },
        emptyReader,
      ),
      /Invalid android-info\.txt requirement key/,
    );
  });

  it("throws AbortError when pre-aborted or aborted mid-flight during readVar", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const { readVar, queries } = makeVarReader({ product: "cheetah" });
    await assert.rejects(
      checkAndroidInfoRequirements({ product: ["cheetah"] }, readVar, preAborted.signal),
      { name: "AbortError" },
    );
    assert.equal(queries.length, 0);

    const midFlight = new AbortController();
    const abortingReader = async (): Promise<string | null> => {
      midFlight.abort();
      return null;
    };
    await assert.rejects(
      checkAndroidInfoRequirements({ product: ["cheetah"] }, abortingReader, midFlight.signal),
      { name: "AbortError" },
    );
  });

  it("rejects traversal, oversized paths, non-empty dirs, and duplicate ZIP entries", () => {
    const tooLong = `${"a".repeat(4093)}.img`;
    assert.throws(() => indexPackageEntries([makeEntry("../evil.img")]), /Unsafe ZIP entry path/);
    assert.throws(
      () => indexPackageEntries([makeEntry("images/%2e%2e/boot.img")]),
      /Unsafe ZIP entry path/,
    );
    assert.throws(() => indexPackageEntries([makeEntry(tooLong)]), /Unsafe ZIP entry path/);
    assert.throws(() => indexPackageEntries([makeEntry("dir/", 4)]), /Unsafe ZIP entry path/);
    assert.throws(
      () => indexPackageEntries([makeEntry("Boot.img"), makeEntry("boot.img")]),
      /Duplicate ZIP entry path/,
    );
    const byPath = indexPackageEntries([
      makeEntry("images/", 0),
      makeEntry("a/boot.img"),
      makeEntry("b/boot.img"),
    ]);
    assert.throws(() => findPackageEntry(byPath, "boot.img"), /Ambiguous duplicate ZIP entry/);
    assert.throws(() => findPackageEntry(byPath, tooLong), /Unsafe update package filename/);
  });

  it("validates update-super order, ifWipe, skipped slot-other tasks, and safe names", () => {
    const info = makeDeviceInfo();
    const byPath = indexPackageEntries([makeEntry("system.img"), makeEntry("super_empty.img")]);
    const lateSuper: FastbootInfoTask[] = [
      makeFlashTask("system"),
      { kind: "update-super", ifWipe: false },
    ];
    assert.throws(
      () => validateFastbootTasks(lateSuper, byPath, false, info),
      /update-super after logical/,
    );
    assert.throws(
      () => validateFastbootTasks([makeFlashTask("boot")], byPath, false, info),
      /missing "boot.img"/,
    );
    const wipeTask = [makeFlashTask("userdata", { ifWipe: true })];
    assert.doesNotThrow(() => validateFastbootTasks(wipeTask, byPath, false, info));
    assert.throws(
      () => validateFastbootTasks(wipeTask, byPath, true, info),
      /missing "userdata\.img"/,
    );
    const skippedSlotOther: FastbootInfoTask[] = [
      makeFlashTask("system", { filename: "system_other.img", slotOther: true }),
      { kind: "update-super", ifWipe: false },
    ];
    assert.doesNotThrow(() =>
      validateFastbootTasks(skippedSlotOther, byPath, false, makeDeviceInfo({ slotCount: 1 })),
    );
    assert.doesNotThrow(() =>
      validateFastbootTasks(skippedSlotOther, byPath, false, makeDeviceInfo({ currentSlot: null })),
    );
    assert.throws(() => assertSafePartition("bad;part"), /Unsafe fastboot partition/);
    assert.throws(() => assertSafePartition("__proto__"), /Unsafe fastboot partition/);
  });

  it("orders fallback tasks and maps secondary other images to target partitions", () => {
    const byPath = indexPackageEntries([
      makeEntry("userdata.img"),
      makeEntry("vendor_other.img"),
      makeEntry("vendor.img"),
      makeEntry("system_other.img"),
      makeEntry("system.img"),
      makeEntry("super_empty.img"),
      makeEntry("boot_other.img"),
      makeEntry("boot.img"),
      makeEntry("bootloader.img"),
    ]);
    const tasks = buildFallbackTasks(byPath, makeDeviceInfo());
    assert.deepEqual(
      tasks.map((task) =>
        task.kind === "flash"
          ? `flash:${task.partition}:${task.filename}:${task.slotOther}:${task.ifWipe}`
          : task.kind === "reboot"
            ? `reboot:${task.target}`
            : task.kind,
      ),
      [
        "flash:bootloader:bootloader.img:false:false",
        "flash:boot:boot.img:false:false",
        "flash:boot:boot_other.img:true:false",
        "reboot:fastboot",
        "update-super",
        "flash:system:system.img:false:false",
        "flash:system:system_other.img:true:false",
        "flash:vendor:vendor.img:false:false",
        "flash:vendor:vendor_other.img:true:false",
        "flash:userdata:userdata.img:false:true",
      ],
    );
  });

  it("handles userspace, non-dynamic fallback branches, slot policy, and duplicates", () => {
    const logicalOnly = indexPackageEntries([makeEntry("system.img")]);
    const userspaceTasks = buildFallbackTasks(logicalOnly, makeDeviceInfo({ isUserspace: true }));
    const nonDynamicTasks = buildFallbackTasks(
      logicalOnly,
      makeDeviceInfo({ hasDynamicPartitions: false }),
    );
    assert.deepEqual(userspaceTasks.map((task) => task.kind), ["flash"]);
    assert.deepEqual(nonDynamicTasks.map((task) => task.kind), ["flash"]);
    const slotOtherTask = makeFlashTask("system", {
      filename: "system_other.img",
      slotOther: true,
    });
    assert.equal(resolveSlotPolicy(slotOtherTask, makeDeviceInfo({ currentSlot: "a" })), "b");
    assert.equal(resolveSlotPolicy(slotOtherTask, makeDeviceInfo({ slotCount: 1 })), null);
    const dup = indexPackageEntries([makeEntry("boot.img"), makeEntry("nested/boot.img")]);
    assert.throws(() => buildFallbackTasks(dup, makeDeviceInfo()), /Duplicate partition image/);
  });

  it("rejects empty, inactive-only, reboot-only, and no-op update-super plans", () => {
    const info = makeDeviceInfo();
    const byPath = indexPackageEntries([makeEntry("userdata.img")]);
    const wipeOnly: FastbootInfoTask[] = [
      makeFlashTask("userdata", { ifWipe: true }),
    ];
    const rebootOnly: FastbootInfoTask[] = [
      makeFlashTask("userdata", { ifWipe: true }),
      { kind: "reboot", target: "fastboot", ifWipe: false },
    ];
    const emptySuper: FastbootInfoTask[] = [{ kind: "update-super", ifWipe: false }];
    assert.throws(
      () => prepareActiveFastbootTasks([], byPath, info, false),
      /no active flashable tasks/,
    );
    assert.throws(
      () => prepareActiveFastbootTasks(wipeOnly, byPath, info, false),
      /no active flashable tasks/,
    );
    assert.throws(
      () => prepareActiveFastbootTasks(rebootOnly, byPath, info, false),
      /no active flashable tasks/,
    );
    assert.throws(
      () => prepareActiveFastbootTasks(emptySuper, byPath, info, false),
      /no active flashable tasks/,
    );
    assert.equal(prepareActiveFastbootTasks(wipeOnly, byPath, info, true).length, 1);
    assert.equal(
      prepareActiveFastbootTasks(
        [{ kind: "erase", partition: "cache", ifWipe: false }],
        byPath,
        info,
        false,
      ).length,
      1,
    );
  });

  it("rejects tasks after terminal reboots but allows non-terminal reboots", () => {
    const info = makeDeviceInfo();
    const byPath = indexPackageEntries([makeEntry("boot.img")]);
    const afterRecovery: FastbootInfoTask[] = [
      { kind: "reboot", target: "recovery", ifWipe: false },
      makeFlashTask("boot"),
    ];
    const afterSystem: FastbootInfoTask[] = [
      { kind: "reboot", target: "system", ifWipe: false },
      makeFlashTask("boot"),
    ];
    const nonTerminal: FastbootInfoTask[] = [
      { kind: "reboot", target: "bootloader", ifWipe: false },
      { kind: "reboot", target: "fastboot", ifWipe: false },
      makeFlashTask("boot"),
    ];
    const terminalLast: FastbootInfoTask[] = [
      makeFlashTask("boot"),
      { kind: "reboot", target: "recovery", ifWipe: false },
    ];
    const inactiveWipeReboot: FastbootInfoTask[] = [
      { kind: "reboot", target: "system", ifWipe: true },
      makeFlashTask("boot"),
    ];
    assert.throws(
      () => prepareActiveFastbootTasks(afterRecovery, byPath, info, false),
      /terminal reboot "recovery"/,
    );
    assert.throws(
      () => prepareActiveFastbootTasks(afterSystem, byPath, info, false),
      /terminal reboot "system"/,
    );
    assert.equal(prepareActiveFastbootTasks(nonTerminal, byPath, info, false).length, 3);
    assert.equal(prepareActiveFastbootTasks(terminalLast, byPath, info, false).length, 2);
    assert.equal(prepareActiveFastbootTasks(inactiveWipeReboot, byPath, info, false).length, 1);
  });

  it("enforces exact deflate limits, default cap, and stored entry exemptions", () => {
    const info = makeDeviceInfo();
    const limit = 1024;
    const byPath = indexPackageEntries([
      makeEntry("exact.img", limit, ZIP_METHOD_DEFLATE),
      makeEntry("over.img", limit + 1, ZIP_METHOD_DEFLATE),
      makeEntry("super_empty.img", limit + 1, ZIP_METHOD_DEFLATE),
      makeEntry("def_ok.img", MAX_FASTBOOT_DEFLATE_BYTES, ZIP_METHOD_DEFLATE),
      makeEntry("def_over.img", MAX_FASTBOOT_DEFLATE_BYTES + 1, ZIP_METHOD_DEFLATE),
      makeEntry("system.img", MAX_FASTBOOT_DEFLATE_BYTES + 1, ZIP_METHOD_STORE),
    ]);
    assert.equal(
      prepareActiveFastbootTasks([makeFlashTask("exact")], byPath, info, false, limit).length,
      1,
    );
    assert.throws(
      () => prepareActiveFastbootTasks([makeFlashTask("over")], byPath, info, false, limit),
      /Deflated entry "over\.img" \(1025 B\) exceeds 1024 B limit/,
    );
    const superTask: FastbootInfoTask[] = [{ kind: "update-super", ifWipe: false }];
    assert.throws(
      () => prepareActiveFastbootTasks(superTask, byPath, info, false, limit),
      /Deflated entry "super_empty\.img" \(1025 B\) exceeds 1024 B limit/,
    );
    assert.equal(
      prepareActiveFastbootTasks([makeFlashTask("def_ok")], byPath, info, false).length,
      1,
    );
    assert.throws(
      () => prepareActiveFastbootTasks([makeFlashTask("def_over")], byPath, info, false),
      /Deflated entry "def_over\.img"/,
    );
    assert.equal(
      prepareActiveFastbootTasks([makeFlashTask("system")], byPath, info, false, limit).length,
      1,
    );
  });

  it("rejects unsupported compression methods and invalid deflate limits", () => {
    const info = makeDeviceInfo();
    const byPath = indexPackageEntries([
      makeEntry("boot.img", 16, ZIP_METHOD_STORE),
      makeEntry("m9.img", 16, 9),
      makeEntry("m12.img", 16, 12),
      makeEntry("m93.img", 16, 93),
    ]);
    for (const name of ["m9", "m12", "m93"]) {
      assert.throws(
        () => prepareActiveFastbootTasks([makeFlashTask(name)], byPath, info, false),
        /unsupported ZIP compression method/,
      );
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      assert.throws(
        () => prepareActiveFastbootTasks([makeFlashTask("boot")], byPath, info, false, bad),
        RangeError,
      );
      assert.throws(
        () => resolveEntryExtractionLimit(makeEntry("boot.img", 16, ZIP_METHOD_DEFLATE), bad),
        RangeError,
      );
    }
    assert.equal(
      resolveEntryExtractionLimit(makeEntry("boot.img", 16, ZIP_METHOD_STORE), 512),
      undefined,
    );
    assert.equal(
      resolveEntryExtractionLimit(makeEntry("boot.img", 16, ZIP_METHOD_DEFLATE), 512),
      512,
    );
  });

  it("skips slot-other entry checks on non-A/B devices and rejects no-op slot-other plans", () => {
    const nonAb = makeDeviceInfo({ slotCount: 1 });
    const byPath = indexPackageEntries([
      makeEntry("boot.img", 16, ZIP_METHOD_STORE),
      makeEntry("system_other.img", 4096, 93),
    ]);
    const slotOtherOnly: FastbootInfoTask[] = [
      makeFlashTask("system", { filename: "system_other.img", slotOther: true }),
    ];
    assert.throws(
      () => prepareActiveFastbootTasks(slotOtherOnly, byPath, nonAb, false, 1024),
      /no active flashable tasks/,
    );
    const mixed: FastbootInfoTask[] = [
      makeFlashTask("boot"),
      makeFlashTask("system", { filename: "system_other.img", slotOther: true }),
    ];
    assert.equal(prepareActiveFastbootTasks(mixed, byPath, nonAb, false, 1024).length, 2);
  });

  it("rejects nested prefixes, blank probes, control chars, and missing images", async () => {
    const { readVar, queries } = makeVarReader({
      product: "cheetah",
      "has-slot:vendor": "no",
      "partition-type:vendor": "",
      "partition-size:vendor": "   ",
      "is-logical:vendor": "\t",
      "partition-type:system": "ext4",
    });
    for (const key of [
      "reject:reject:version-bootloader",
      "reject:require-for-product:cheetah:version-bootloader",
      "require-for-product:cheetah:reject:version-bootloader",
      "require-for-product:panther:require-for-product:cheetah:version-bootloader",
      "require-for-product:panther:bad;var",
    ]) {
      await assert.rejects(
        checkAndroidInfoRequirements({ [key]: ["1.0"] }, readVar),
        /Unsafe android-info\.txt variable/,
      );
    }
    assert.equal(queries.length, 0);
    await assert.rejects(
      checkAndroidInfoRequirements({ "partition-exists": ["vendor"] }, readVar),
      /missing partition "vendor"/,
    );
    await checkAndroidInfoRequirements({ "partition-exists": ["system"] }, readVar);
    assert.throws(
      () => indexPackageEntries([makeEntry("boot\u0000.img")]),
      /Unsafe ZIP entry path/,
    );
    const info = makeDeviceInfo();
    const empty = indexPackageEntries([]);
    assert.throws(
      () => prepareActiveFastbootTasks([makeFlashTask("boot")], empty, info, false),
      /missing "boot\.img" for "boot"/,
    );
    const superOnly: FastbootInfoTask[] = [{ kind: "update-super", ifWipe: false }];
    assert.throws(
      () => prepareActiveFastbootTasks(superOnly, empty, info, false),
      /no active flashable tasks/,
    );
  });
});
