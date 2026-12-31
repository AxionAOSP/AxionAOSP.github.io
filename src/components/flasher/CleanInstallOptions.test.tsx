// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  CdnFileEntry, LocalPackageSelection, OtaReleaseEntry, SlotFlashPolicy,
} from "@/lib/flasher/types";
import { CleanInstallOptions } from "./CleanInstallOptions";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestEvent,
} from "./domTestHarness";

const RELEASE: OtaReleaseEntry = {
  datetime: 1764115200,
  filename: "axion-2.9-OFFICIAL-GMS-Galaxian.zip",
  id: "abc123",
  romtype: "OFFICIAL",
  size: 2 * 1024 ** 3,
  version: "2.9",
  url: "https://cdn.axionos.org/Galaxian/axion-2.9.zip",
  firmware_url: "https://cdn.axionos.org/Galaxian/fw.zip",
  firmware_filename: "Galaxian-fw.zip",
  firmware_size: 96 * 1024 ** 2,
  firmware_partitions: ["radio", "bootloader"],
};

const CDN_VENDOR_BOOT: CdnFileEntry = {
  name: "vendor_boot.img",
  size: 64 * 1024 ** 2,
  checksum: "deadbeef",
  downloads: 12,
  date: "2026-11-26",
  url: "/Galaxian/vendor_boot.img",
  absoluteUrl: "https://cdn.axionos.org/Galaxian/vendor_boot.img",
  type: "partition-image",
  partitionName: "vendor_boot",
};

describe("CleanInstallOptions", () => {
  afterEach(cleanupActiveTestDom);

  it("renders boot image matches, scoped DOM IDs, and advanced slot/wipe options", () => {
    const { appRoot, root } = installTestDom();
    const profile = getDeviceFlashProfile("Galaxian");
    const localVendorBoot: LocalPackageSelection = {
      file: new File([new Uint8Array(1024)], "vendor_boot.img"),
      type: "partition-image",
      partitionName: "vendor_boot",
    };
    const slots: Array<SlotFlashPolicy | "auto"> = [];
    const wipes: boolean[] = [];
    const fws: boolean[] = [];
    renderInAct(
      root,
      <>
        <CleanInstallOptions
          release={RELEASE}
          profile={profile}
          cdnImages={{ vendor_boot: CDN_VENDOR_BOOT }}
          localPackages={[localVendorBoot]}
          effectiveTopology="ab-vab"
          includeFirmwareOta={false}
          onIncludeFirmwareOtaChange={(value) => {
            fws.push(value);
          }}
          wipeSuper={false}
          onWipeSuperChange={(value) => {
            wipes.push(value);
          }}
          slotOverride="auto"
          onSlotOverrideChange={(value) => {
            slots.push(value);
          }}
          disabled={false}
        />
        <CleanInstallOptions
          release={RELEASE}
          profile={profile}
          cdnImages={{ vendor_boot: CDN_VENDOR_BOOT }}
          localPackages={[]}
          effectiveTopology="ab-vab"
          includeFirmwareOta={false}
          onIncludeFirmwareOtaChange={() => undefined}
          wipeSuper={false}
          onWipeSuperChange={() => undefined}
          slotOverride="auto"
          onSlotOverrideChange={() => undefined}
          disabled={false}
        />
      </>,
    );
    const fwSwitches = appRoot.querySelectorAll('button[role="switch"]');
    assert.equal(fwSwitches.length, 2);
    assert.notEqual(fwSwitches[0].getAttribute("id"), fwSwitches[1].getAttribute("id"));
    assert.ok(appRoot.textContent.includes("Local file ready"));
    assert.ok(appRoot.textContent.includes("Available"));
    asHtmlElement(fwSwitches[0], "first firmware switch").click();
    assert.deepEqual(fws, [true]);

    const advBtns = appRoot.querySelectorAll("button")
      .filter((el) => el.textContent.includes("Advanced options"));
    asHtmlElement(advBtns[0] ?? null, "advanced options toggle").click();
    const select = asHtmlElement(appRoot.querySelector("select"), "slot select");
    const firstOpt = select.querySelector("option");
    assert.equal(
      (firstOpt?.getAttribute("class") ?? "").includes("bg-[var(--color-axion-bg)]"),
      true,
    );
    Object.assign(select, { value: "all" });
    select.dispatchEvent(new TestEvent("change"));
    assert.deepEqual(slots, ["all"]);
    const allSwitches = appRoot.querySelectorAll('button[role="switch"]');
    asHtmlElement(allSwitches[1] ?? null, "wipe super switch").click();
    assert.deepEqual(wipes, [true]);
  });

  it(
    "shows recovery-only note and hides slot/wipe options for Samsung recovery-only devices",
    () => {
    const { appRoot, root } = installTestDom();
    const profile = getDeviceFlashProfile("a52sxq");
    renderInAct(
      root,
      <CleanInstallOptions
        release={{ ...RELEASE, firmware_url: undefined }}
        profile={profile}
        cdnImages={{}}
        localPackages={[]}
        effectiveTopology="samsung-recovery-only"
        includeFirmwareOta={false}
        onIncludeFirmwareOtaChange={() => undefined}
        wipeSuper={false}
        onWipeSuperChange={() => undefined}
        slotOverride="auto"
        onSlotOverrideChange={() => undefined}
        disabled={false}
      />,
    );
    assert.ok(appRoot.textContent.includes("does not need separate boot images"));
    assert.equal(appRoot.querySelector("select"), null);
    assert.equal(appRoot.querySelector('button[role="switch"]'), null);
  });
});
