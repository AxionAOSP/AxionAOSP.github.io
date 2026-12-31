// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CdnFileEntry, DeviceFlashProfile, DeviceTopologyType } from "./types";
import {
  enrichFallbackProfileWithCdn, formatTopologyLabel, getDeviceFlashProfile,
  isAbTopology, SAMSUNG_RECOVERY_HINT,
} from "./deviceProfiles";

function makeCdnEntry(name: string): CdnFileEntry {
  return {
    name, size: 1024, checksum: "abc", downloads: 1, date: "2026-01-01",
    url: `/${name}`, absoluteUrl: `https://example.com/${name}`, type: "partition-image",
  };
}

const ALL_82_OFFICIAL_CODENAMES = [
  "akita", "blazer", "bluejay", "cheetah", "frankel", "husky", "lynx",
  "mustang", "oriole", "panther", "raven", "shiba", "tokay", "caiman",
  "komodo", "felix", "tangorpro", "alioth", "munch", "Galaxian", "LG8n",
  "LH7n", "X6880", "X6882", "Pong", "instantnoodle", "instantnoodlep",
  "kebab", "lemonades", "lancelot", "merlinx", "miatoll", "surya", "sweet",
  "rubyx", "duchamp", "vili", "Pacman", "PacmanPro", "rodin", "xaga",
  "mumba", "bangkk", "fogos", "haydn", "cancunf", "Tetris", "nabu", "pipa",
  "lemonade", "lemonadep", "giulia", "giuliac", "macan", "macanc", "onyx",
  "peridot", "uke", "dodge", "fuxi", "marble", "mondrian", "redwood",
  "tanzanite", "a52sxq", "RM6785", "raphael", "bitra", "spartan", "begonia",
  "blossom", "even", "lavender", "r5x", "violet", "beryllium", "X01BD",
  "Mi8937_4_19", "avicii", "garnet", "oscaro", "S666LN",
] as const;

describe("deviceProfiles", () => {
  it("registers all 82 official codenames with trimmed case-insensitive lookup", () => {
    assert.equal(ALL_82_OFFICIAL_CODENAMES.length, 82);
    for (const codename of ALL_82_OFFICIAL_CODENAMES) {
      const exact = getDeviceFlashProfile(codename);
      assert.equal(exact.source, "registry", `missing registry entry for ${codename}`);
      assert.equal(getDeviceFlashProfile(codename.toLowerCase()).codename, exact.codename);
      assert.equal(getDeviceFlashProfile(codename.toUpperCase()).codename, exact.codename);
      assert.equal(getDeviceFlashProfile(`  ${codename.toUpperCase()}  `).codename, exact.codename);
    }
  });

  it("encodes A/B bootstrap partitions, slot policies, and wipe-super rules", () => {
    const cheetah = getDeviceFlashProfile("cheetah");
    assert.deepEqual([cheetah.topology, cheetah.recoveryEntry], ["ab-vab", "manual-keys"]);
    assert.deepEqual(
      cheetah.bootstrapPartitions.map((p) => [p.partition, p.slotPolicy]),
      [["vendor_boot", "active"]]
    );

    const galaxian = getDeviceFlashProfile("galaxian");
    assert.deepEqual(
      [galaxian.codename, galaxian.supportsWipeSuper, galaxian.wipeSuperRecommendedFromStock],
      ["Galaxian", true, true]
    );
    assert.deepEqual(
      galaxian.bootstrapPartitions.map((p) => [p.partition, p.slotPolicy]),
      [["vendor_boot", "all"]]
    );

    const x6882 = getDeviceFlashProfile("X6882");
    assert.equal(x6882.bootstrapPartitions[0]?.slotPolicy, "all");
    assert.ok(x6882.notes.some(
      (n) => n.detail.includes("Error applying update: 5") &&
        n.detail.includes("updates without wiping data")
    ));

    const nabu = getDeviceFlashProfile("nabu");
    assert.deepEqual(
      nabu.bootstrapPartitions.map((p) => [p.partition, p.slotPolicy]),
      [["boot", "ab-suffix"], ["dtbo", "ab-suffix"], ["vendor_boot", "ab-suffix"]]
    );

    const peridot = getDeviceFlashProfile("peridot");
    assert.deepEqual(
      peridot.bootstrapPartitions.map((p) => p.partition),
      ["boot", "dtbo", "init_boot", "recovery", "vendor_boot"]
    );
  });

  it("encodes manual recovery keys, copy-partitions, and firmware notes", () => {
    const xaga = getDeviceFlashProfile("xaga");
    assert.equal(xaga.recoveryEntry, "manual-keys");
    assert.ok(
      xaga.notes.some(
        (n) => n.severity === "critical" && /fastboot reboot recovery/i.test(n.detail)
      )
    );

    const rodin = getDeviceFlashProfile("rodin");
    assert.equal(rodin.recoveryEntry, "fastboot-reboot-keys");
    assert.ok(rodin.notes.some((n) => n.id === "rodin-reboot-volup"));

    const mumba = getDeviceFlashProfile("mumba");
    assert.deepEqual(
      mumba.bootstrapPartitions.map((p) => p.partition),
      ["recovery", "vendor_boot"]
    );
    assert.ok(
      mumba.notes.some(
        (n) => n.severity === "critical" &&
          n.title === "Run copy-partitions before you install ROM" &&
          n.detail.includes("copy-partitions")
      )
    );

    const lemonade = getDeviceFlashProfile("lemonade");
    assert.deepEqual(
      lemonade.bootstrapPartitions.map((p) => p.partition),
      ["dtbo", "vbmeta", "vendor_boot", "boot"]
    );
    assert.ok(lemonade.notes.some((n) => n.id === "oneplus9-firmware-sideload"));
  });

  it("encodes A-only dynamic, legacy, and Samsung recovery-only topologies", () => {
    const miatoll = getDeviceFlashProfile("miatoll");
    assert.deepEqual(
      [miatoll.topology, miatoll.supportsDynamicPartitions, miatoll.supportsVirtualAb],
      ["a-only-dynamic", true, false]
    );
    assert.equal(miatoll.bootstrapPartitions[0]?.slotPolicy, "none");

    const raphael = getDeviceFlashProfile("raphael");
    assert.deepEqual(
      [raphael.topology, raphael.recoveryEntry],
      ["a-only-dynamic", "recovery-only"]
    );
    assert.ok(raphael.notes.some((n) => /F2FS/i.test(n.detail) && /retrofit/i.test(n.detail)));

    const lavender = getDeviceFlashProfile("lavender");
    assert.deepEqual(
      [lavender.topology, lavender.supportsDynamicPartitions],
      ["a-only-legacy", false]
    );
    assert.equal(getDeviceFlashProfile("beryllium").topology, "a-only-legacy");

    const samsung = getDeviceFlashProfile("a52sxq");
    assert.deepEqual(
      [samsung.topology, samsung.supportsFastboot, samsung.recoveryEntry],
      ["samsung-recovery-only", false, "recovery-only"]
    );
    assert.ok(
      samsung.notes.some(
        (n) => n.severity === "critical" &&
          n.title === "Samsung Download Mode does not support Fastboot"
      )
    );
  });

  it("guards prototype keys and isolates returned profiles from caller mutation", () => {
    for (const key of ["constructor", "__proto__", "toString", "prototype", "hasOwnProperty"]) {
      const profile = getDeviceFlashProfile(key);
      assert.deepEqual([profile.source, profile.topology], ["generic-fallback", "unknown"]);
    }

    const mutated = getDeviceFlashProfile("giuliac");
    mutated.bootstrapPartitions[0].partition = "corrupted";
    mutated.bootstrapPartitions.push({
      partition: "injected", filename: "injected.img", slotPolicy: "active",
    });
    mutated.notes[0].detail = "corrupted";
    mutated.notes.push({ id: "fake", severity: "critical", title: "Fake", detail: "Fake" });

    const freshGiuliac = getDeviceFlashProfile("giuliac");
    assert.equal(freshGiuliac.bootstrapPartitions.length, 4);
    assert.equal(freshGiuliac.bootstrapPartitions[0].partition, "boot");
    assert.equal(freshGiuliac.notes.length, 2);
    assert.notEqual(freshGiuliac.notes[0].detail, "corrupted");

    const freshGiulia = getDeviceFlashProfile("giulia");
    assert.equal(freshGiulia.notes.length, 1);
    assert.equal(freshGiulia.notes[0].title, "Match stock firmware on both slots");
    assert.notEqual(freshGiulia.notes[0].detail, "corrupted");

    const fallback = getDeviceFlashProfile("unknown_device");
    fallback.notes[0].title = "Mutated";
    const freshFallback = getDeviceFlashProfile("unknown_device");
    assert.equal(freshFallback.notes[0].title, "Generic device profile");
    assert.ok(freshFallback.notes[0].detail.includes("partition layout automatically"));
  });

  it("enriches generic-fallback profiles from CDN images in standard order", () => {
    const base = getDeviceFlashProfile("futurephone");
    const enriched = enrichFallbackProfileWithCdn(base, {
      recovery: makeCdnEntry("recovery-custom.img"),
      super_empty: makeCdnEntry("super_empty.img"),
      vendor_kernel_boot: makeCdnEntry("vendor_kernel_boot.img"),
      system: makeCdnEntry("system.img"),
      dtbo: makeCdnEntry("dtbo.img"),
      boot: makeCdnEntry("boot.img"),
      vendor_boot: makeCdnEntry("vendor_boot.img"),
      init_boot: makeCdnEntry("init_boot.img"),
    });
    assert.notEqual(enriched, base);
    assert.deepEqual(
      [enriched.source, enriched.supportsWipeSuper, base.bootstrapPartitions.length],
      ["generic-fallback", true, 0]
    );
    assert.deepEqual(enriched.bootstrapPartitions, [
      { partition: "boot", filename: "boot.img", slotPolicy: "active" },
      { partition: "init_boot", filename: "init_boot.img", slotPolicy: "active" },
      { partition: "dtbo", filename: "dtbo.img", slotPolicy: "active" },
      { partition: "vendor_boot", filename: "vendor_boot.img", slotPolicy: "active" },
      { partition: "vendor_kernel_boot", filename: "vendor_kernel_boot.img", slotPolicy: "active" },
      { partition: "recovery", filename: "recovery-custom.img", slotPolicy: "active" },
    ]);

    const onlySuper = enrichFallbackProfileWithCdn(base, {
      super_empty: makeCdnEntry("super_empty.img"),
    });
    assert.deepEqual(
      [onlySuper.bootstrapPartitions.length, onlySuper.supportsWipeSuper],
      [0, true]
    );
    const onlyBoot = enrichFallbackProfileWithCdn(base, { boot: makeCdnEntry("boot.img") });
    assert.deepEqual(
      [onlyBoot.bootstrapPartitions.map((p) => p.partition), onlyBoot.supportsWipeSuper],
      [["boot"], false]
    );
  });

  it("leaves registry, non-fastboot, populated, and empty-CDN profiles unchanged", () => {
    const cdn = { boot: makeCdnEntry("boot.img"), super_empty: makeCdnEntry("super_empty.img") };
    const registry = getDeviceFlashProfile("cheetah");
    assert.equal(enrichFallbackProfileWithCdn(registry, cdn), registry);

    const noFastboot = { ...getDeviceFlashProfile("futurephone"), supportsFastboot: false };
    assert.equal(enrichFallbackProfileWithCdn(noFastboot, cdn), noFastboot);

    const populated: DeviceFlashProfile = {
      ...getDeviceFlashProfile("futurephone"),
      bootstrapPartitions: [{ partition: "recovery", filename: "r.img", slotPolicy: "active" }],
    };
    assert.equal(enrichFallbackProfileWithCdn(populated, cdn), populated);

    const fallback = getDeviceFlashProfile("futurephone");
    assert.equal(enrichFallbackProfileWithCdn(fallback, {}), fallback);
    assert.equal(
      enrichFallbackProfileWithCdn(fallback, { system: makeCdnEntry("system.img") }),
      fallback
    );
    assert.equal(
      SAMSUNG_RECOVERY_HINT,
      "Samsung Download Mode does not support Fastboot. " +
        "Boot into your pre-installed custom recovery and start ADB Sideload."
    );
  });

  it("formats topology labels and classifies A/B topologies", () => {
    assert.equal(isAbTopology("ab-vab"), true);
    assert.equal(isAbTopology("a-only-dynamic"), false);
    const expectedLabels: ReadonlyArray<readonly [DeviceTopologyType, string]> = [
      ["ab-vab", "Virtual A/B"],
      ["ab-dynamic", "A/B (Dynamic)"],
      ["ab-legacy", "A/B (Legacy)"],
      ["a-only-dynamic", "A-Only (Dynamic)"],
      ["a-only-legacy", "A-Only (Legacy)"],
      ["samsung-recovery-only", "Samsung (Custom Recovery)"],
      ["unknown", "Unknown layout"],
    ];
    for (const [topology, label] of expectedLabels) {
      assert.equal(formatTopologyLabel(topology), label);
    }
    assert.equal(Reflect.apply(formatTopologyLabel, null, ["constructor"]), "Unknown layout");
  });
});
