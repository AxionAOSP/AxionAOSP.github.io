// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildLiveDeviceInfoFromProps,
  isAdbMode,
  isAxionBuildProps,
  parseGetpropOutput,
} from "./adbProps";
import type { DeviceTopologyType, LiveDeviceInfo, UsbConnectionMode } from "./types";

function assertDeviceInfo(
  mode: UsbConnectionMode,
  props: Record<string, string>,
  expected: Partial<LiveDeviceInfo>,
  label: string,
): void {
  const device = buildLiveDeviceInfoFromProps(mode, "SER01", props);
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(Reflect.get(device, key), value, `${label}.${key}`);
  }
}

describe("adbProps getprop parsing and device info", () => {
  it("parses multi-line getprop with inner brackets and skips prototype keys", () => {
    const rawProps = [
      "malformed line without brackets",
      "[persist.sys.boot.reason.history]: [reboot,1700000000",
      "cold,1699999000]",
      "",
      "[persist.vendor.log]: [line1",
      "stage [ok]",
      "line3]",
      "[ro.product.device]: [panther]",
      "[__proto__]: [line1",
      "[ro.fake]: [evil]",
      "line3]",
      "[ro.empty.prop]: []",
      "[constructor]: [y]",
      "[prototype]: [z]",
      "[toString]: [w]",
      "[persist.eof.note]: [head",
      "mid [ok]",
      "tail]",
    ].join("\r\n");
    const parsed = parseGetpropOutput(rawProps);
    assert.deepEqual(parsed, {
      "persist.sys.boot.reason.history": "reboot,1700000000\ncold,1699999000",
      "persist.vendor.log": "line1\nstage [ok]\nline3",
      "ro.product.device": "panther",
      "ro.empty.prop": "",
      "persist.eof.note": "head\nmid [ok]\ntail",
    });
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.hasOwn(parsed, key), false);
    }
    assert.equal(typeof parsed.toString, "function");
  });

  it("classifies device topologies including retrofit flags and Samsung A/B", () => {
    const cases: [string, Record<string, string>, DeviceTopologyType][] = [
      ["ab-vab", { "ro.build.ab_update": "true", "ro.virtual_ab.enabled": "true" }, "ab-vab"],
      ["ab-vab-retro", {
        "ro.build.ab_update": "y",
        "ro.boot.dynamic_partitions": "false",
        "ro.boot.dynamic_partitions_retrofit": "true",
        "ro.virtual_ab.enabled": "false",
        "ro.virtual_ab.retrofit": "true",
      }, "ab-vab"],
      ["ab-dynamic", {
        "ro.build.ab_update": "on",
        "ro.boot.dynamic_partitions": "on",
        "ro.virtual_ab.enabled": "n",
      }, "ab-dynamic"],
      ["ab-legacy", { "ro.build.ab_update": "true", "ro.boot.slot_suffix": "_b" }, "ab-legacy"],
      ["a-only-dyn", {
        "ro.build.ab_update": "false", "ro.boot.dynamic_partitions": "true",
      }, "a-only-dynamic"],
      ["a-only-leg", {
        "ro.product.manufacturer": "", "ro.product.vendor.manufacturer": "Xiaomi",
      }, "a-only-legacy"],
      ["samsung-vendor", {
        "ro.product.manufacturer": "",
        "ro.product.vendor.manufacturer": "samsung",
        "ro.boot.dynamic_partitions": "true",
      }, "samsung-recovery-only"],
      ["samsung-brand", {
        "ro.product.manufacturer": "", "ro.product.brand": "Samsung",
      }, "samsung-recovery-only"],
      ["samsung-ab", {
        "ro.product.manufacturer": "samsung",
        "ro.build.ab_update": "true",
        "ro.boot.slot_suffix": "_a",
        "ro.virtual_ab.enabled": "true",
      }, "samsung-recovery-only"],
      ["unknown", { "ro.product.device": "panther" }, "unknown"],
    ];
    for (const [label, props, detectedTopology] of cases) {
      assertDeviceInfo("adb-device", props, { detectedTopology }, label);
    }
  });

  it("resolves super partition names, retrofit flags, and getprop metadata", () => {
    assertDeviceInfo(
      "adb-device",
      {
        "ro.axion.device": "panther",
        "ro.boot.slot_suffix": "_a",
        "ro.product.name": "axion_panther",
        "ro.axion.build.version": "2.0",
        "ro.axion.releasetype": "OFFICIAL",
        "ro.build.version.incremental": "eng.20260401.120000",
        "ro.build.date.utc": "1775000000",
        "ro.build.ab_update": "true",
        "sys.update.snapshot_status": "merging",
      },
      {
        codename: "panther",
        product: "axion_panther",
        installedVersion: "2.0",
        installedReleaseType: "OFFICIAL",
        slotCount: 2,
        currentSlot: "a",
        installedIncremental: "eng.20260401.120000",
        installedBuildDateUtc: 1775000000,
        superPartitionName: "super",
        snapshotUpdateStatus: null,
      },
      "standard",
    );
    assertDeviceInfo(
      "adb-device",
      {
        "ro.build.ab_update": "true",
        "ro.boot.slot_suffix": "_b",
        "ro.boot.super_partition": "super",
        "ro.virtual_ab.enabled": "true",
      },
      { superPartitionName: "super", detectedTopology: "ab-vab", currentSlot: "b" },
      "explicit-super-ab-vab",
    );
    assertDeviceInfo(
      "adb-device",
      {
        "ro.build.ab_update": "true",
        "ro.boot.slot_suffix": "_a",
        "ro.boot.super_partition": "super",
        "ro.boot.dynamic_partitions": "true",
      },
      { superPartitionName: "super", detectedTopology: "ab-dynamic", currentSlot: "a" },
      "explicit-super-ab-dynamic",
    );
    assertDeviceInfo(
      "adb-device",
      {
        "ro.build.ab_update": "y",
        "ro.boot.slot_suffix": "_a",
        "ro.boot.dynamic_partitions": "false",
        "ro.boot.dynamic_partitions_retrofit": "true",
        "ro.virtual_ab.enabled": "false",
        "ro.virtual_ab.retrofit": "true",
        "ro.boot.super_partition": "system",
        "ro.build.date.utc": "123abc",
      },
      {
        hasDynamicPartitions: true,
        isVirtualAb: true,
        superPartitionName: "system_a",
        installedBuildDateUtc: null,
      },
      "retrofit",
    );
    assertDeviceInfo(
      "adb-device",
      {
        "ro.build.ab_update": "on",
        "ro.boot.slot_suffix": "_b",
        "ro.boot.force_super_partition": "super_forced",
        "ro.boot.super_partition": "system",
      },
      { superPartitionName: "super_forced" },
      "forced",
    );
    assertDeviceInfo(
      "fastbootd",
      {
        "ro.build.ab_update": "true",
        "ro.boot.slot_suffix": "_b",
        "ro.boot.super_partition": "system_b",
      },
      { superPartitionName: "system_b", isUserspace: true },
      "suffixed",
    );
    assertDeviceInfo(
      "adb-recovery",
      { "ro.build.ab_update": "false", "ro.boot.super_partition": "system" },
      { superPartitionName: "system", slotCount: 0 },
      "a-only",
    );
  });

  it("maps installed flavor, boolean aliases, and verified boot unlock states", () => {
    const cases: [string, Record<string, string>, Partial<LiveDeviceInfo>][] = [
      ["version-only", { "ro.axion.build.version": "2.9" }, { installedFlavor: null }],
      ["non-delimited", {
        "ro.axion.build.version": "2.9", "ro.axion.display.version": "2.0-encore-picotown",
      }, { installedFlavor: null }],
      ["display-vanilla", {
        "ro.axion.display.version": "AxionOS-2.0-VANILLA",
      }, { installedFlavor: "VANILLA" }],
      ["version-fallback", {
        "ro.axion.build.version": "2.9",
        "ro.axion.display.version": "2-20260401-encore",
        "ro.axion.version": "2.9-NOESIS-20260401-OFFICIAL-VANILLA-encore",
      }, { installedFlavor: "VANILLA" }],
      ["pico-false", {
        "ro.axion.build.variant": "PICO", "ro.secure": "off", "ro.virtual_ab.enabled": "n",
      }, { installedFlavor: "GMS", secure: false, isVirtualAb: false }],
      ["true-unlocked", {
        "ro.secure": "on", "ro.build.ab_update": "y", "ro.boot.flash.locked": "0",
      }, { secure: true, slotCount: 2, bootloaderUnlocked: true }],
      ["flash-locked", { "ro.boot.flash.locked": "1" }, { bootloaderUnlocked: false }],
      ["vb-orange", { "ro.boot.verifiedbootstate": "orange" }, { bootloaderUnlocked: true }],
      ["vb-green", { "ro.boot.verifiedbootstate": "green" }, { bootloaderUnlocked: false }],
      ["vb-yellow", { "ro.boot.verifiedbootstate": "yellow" }, { bootloaderUnlocked: false }],
      ["vb-red", { "ro.boot.verifiedbootstate": "red" }, { bootloaderUnlocked: false }],
    ];
    for (const [label, props, expected] of cases) {
      assertDeviceInfo("adb-device", props, expected, label);
    }
  });

  it("treats AxionOS getprop builds as bootloader unlocked despite spoofed flags", () => {
    const axionProps = parseGetpropOutput(
      [
        "[ro.boot.flash.locked]: [1]",
        "[ro.boot.verifiedbootstate]: [green]",
        "[ro.axion.display.version]: [2-20260606-UNOFFICIAL-GMS-Pacman]",
      ].join("\n"),
    );
    assertDeviceInfo("adb-device", axionProps, { bootloaderUnlocked: true }, "axion-spoofed");
    assertDeviceInfo(
      "adb-recovery",
      {
        "ro.boot.flash.locked": "1",
        "ro.boot.verifiedbootstate": "green",
        "ro.axion.device": "Pacman",
      },
      { bootloaderUnlocked: true },
      "axion-device-marker",
    );
  });

  it("guards the AxionOS bootloader override to ADB modes only", () => {
    const axionLocked = {
      "ro.boot.flash.locked": "1",
      "ro.boot.verifiedbootstate": "green",
      "ro.axion.display.version": "2-20260606-UNOFFICIAL-GMS-Pacman",
    };
    const axionVbGreen = {
      "ro.boot.verifiedbootstate": "green",
      "ro.axion.device": "Pacman",
    };
    const adbModes: UsbConnectionMode[] = ["adb-device", "adb-recovery", "adb-sideload"];
    for (const mode of adbModes) {
      assert.equal(isAdbMode(mode), true, mode);
      assertDeviceInfo(mode, axionLocked, { bootloaderUnlocked: true }, mode);
    }
    const nonAdbModes: UsbConnectionMode[] = ["fastboot", "fastbootd", "disconnected"];
    for (const mode of nonAdbModes) {
      assert.equal(isAdbMode(mode), false, mode);
      assertDeviceInfo(mode, axionLocked, { bootloaderUnlocked: false }, `${mode}-locked`);
      assertDeviceInfo(mode, axionVbGreen, { bootloaderUnlocked: false }, `${mode}-vb-green`);
    }
    assert.equal(isAxionBuildProps(axionLocked), true);
    assert.equal(isAxionBuildProps({ "ro.axion.display.version": "   " }), false);
    assert.equal(isAxionBuildProps({}), false);
  });

  it("keeps lock flags locked for non-Axion getprop builds", () => {
    const stockProps = parseGetpropOutput(
      [
        "[ro.boot.flash.locked]: [1]",
        "[ro.boot.verifiedbootstate]: [green]",
      ].join("\n"),
    );
    assertDeviceInfo("adb-device", stockProps, { bootloaderUnlocked: false }, "stock-locked");
    assertDeviceInfo(
      "adb-device",
      {
        "ro.boot.flash.locked": "1",
        "ro.boot.verifiedbootstate": "green",
        "ro.axion.display.version": "   ",
      },
      { bootloaderUnlocked: false },
      "blank-marker",
    );
  });
});
