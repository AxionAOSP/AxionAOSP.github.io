// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Root } from "react-dom/client";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import { parseCdnDirectoryListing } from "@/lib/flasher/otaMatch";
import type {
  CdnFileEntry, DeviceFlashProfile, DeviceReleaseBundle, FlashMode, LiveDeviceInfo,
  LocalPackageSelection, OfficialDeviceSummary, OtaReleaseEntry,
} from "@/lib/flasher/types";
import OfficialReleaseMode, { type OfficialReleaseModeProps } from "./OfficialReleaseMode";
import { act } from "react";
import { asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestEvent,
  TestSelectElement, type TestHtmlElement, type TestNode } from "./domTestHarness";

const PROFILE = getDeviceFlashProfile("Galaxian");
const MULTI_PROFILE: DeviceFlashProfile = { ...PROFILE, bootstrapPartitions: [
  { partition: "boot", filename: "boot.img", slotPolicy: "active" },
  { partition: "init_boot", filename: "init_boot.img", slotPolicy: "active" },
  { partition: "vendor_boot", filename: "vendor_boot.img", slotPolicy: "all" }] };
const DEVICE: OfficialDeviceSummary = { codename: "cheetah", name: "Pixel 7 Pro",
  brand: "Google", status: "active", maintainer_ids: ["dev1"] };
const RELEASE: OtaReleaseEntry = {
  datetime: 1767225600, filename: "axion-2.8-NIGHTLY-20260101-OFFICIAL-GMS-cheetah.zip",
  id: "0123456789abcdef0123456789abcdef", romtype: "OFFICIAL", size: 2147483648,
  url: "https://cdn.axionos.org/cheetah/full.zip", version: "2.8", pre_incremental: "20260101",
  delta_id: "fedcba9876543210fedcba9876543210", delta_size: 268435456,
  delta_url: "https://cdn.axionos.org/cheetah/delta.zip",
  firmware_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", firmware_size: 67108864,
  firmware_url: "https://cdn.axionos.org/cheetah/firmware.zip",
};
const [CDN_BOOT, CDN_INIT] = parseCdnDirectoryListing({ files: [
  { name: "cheetah/boot-20261126.img", size: 65536, url: "/cheetah/boot-20261126.img" },
  { name: "init_boot.img", size: 8192, url: "/cheetah/init_boot.img" },
] }, "cheetah");
const makeBundle = (
  gms = [RELEASE], vanilla = [RELEASE], cdnPartitionImages: Record<string, CdnFileEntry> = {}
): DeviceReleaseBundle => ({
  device: DEVICE, profile: PROFILE, gmsReleases: gms, vanillaReleases: vanilla, cdnFiles: [],
  cdnSnapshots: [], cdnDeltaPackages: [], cdnFirmwarePackages: [], cdnFastbootPackages: [],
  cdnPartitionImages, cdnError: null,
});
const makeLive = (codename: string, extra?: Record<string, string>): LiveDeviceInfo =>
  buildLiveDeviceInfoFromProps("adb-device", "SER001", {
    "ro.product.device": codename, "ro.axion.build.version": "2.7", "ro.axion.build.flavor": "GMS",
    "ro.axion.releasetype": "OFFICIAL", "ro.build.version.incremental": "20260101", ...extra,
  });
function mount(
  root: Root, log: string[], overrides?: Partial<OfficialReleaseModeProps>,
  mode: FlashMode = "clean", disabled = false
): void {
  const rec = (tag: string) => (val: unknown) => void log.push(`${tag}:${val}`);
  renderInAct(root, <OfficialReleaseMode mode={mode} disabled={disabled} selectedDevice={DEVICE}
    profile={PROFILE} liveDevice={null} bundle={makeBundle()} bundleLoading={false} flavor="GMS"
    selectedRelease={RELEASE} customReleaseOverride={null} preferDelta includeFirmwareOta={false}
    wipeSuper={false} slotOverride="auto" localPackages={[]} failedDeltaIds={new Set()}
    effectiveTopology="ab-vab" onModeChange={rec("mode")} onFlavorChange={rec("flavor")}
    onSelectRelease={(r) => void log.push(`rel:${r.version}`)}
    onCustomReleaseChange={(r) => void log.push(`custom:${r ? r.version : "null"}`)}
    onPreferDeltaChange={rec("delta")} onIncludeFirmwareOtaChange={rec("fw")}
    onWipeSuperChange={rec("wipe")} onSlotOverrideChange={rec("slot")} {...overrides} />);
}
const el = (node: TestNode, sel: string) => asHtmlElement(node.querySelector(sel), sel);
const findBySuffix = (node: TestNode, attr: string, suffix: string): TestNode | null =>
  node
    .querySelectorAll(`[${attr}]`)
    .find((candidate) => (candidate.getAttribute(attr) ?? "").endsWith(suffix)) ?? null;
const elBySuffix = (node: TestNode, attr: string, suffix: string): TestHtmlElement =>
  asHtmlElement(findBySuffix(node, attr, suffix), `[${attr}$="${suffix}"]`);
const btn = (node: TestNode, text: string): TestHtmlElement => asHtmlElement(node
  .querySelectorAll("button").find((b) => b.textContent.trim() === text) ?? null, text);
const spanCount = (node: TestNode, text: string): number =>
  node.querySelectorAll("span").filter((n) => n.textContent.trim() === text).length;
function changeSelect(select: TestHtmlElement, value: string): void {
  assert.ok(select instanceof TestSelectElement);
  select.value = value;
  act(() => {
    select.dispatchEvent(new TestEvent("change"));
  });
}

describe("OfficialReleaseMode", () => {
  afterEach(cleanupActiveTestDom);
  it("handles variants, release summary wrapping, build picks, and disabled state", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    const relZero: OtaReleaseEntry = { ...RELEASE, size: 0 };
    const older: OtaReleaseEntry = { ...RELEASE, filename: "axion-2.7.zip", version: "2.7" };
    mount(root, log, { selectedRelease: relZero, bundle: makeBundle([relZero, older]) });
    const dds = document.querySelectorAll("dd");
    const fileCls = dds[0]?.getAttribute("class") ?? "";
    const variantGroupCls = elBySuffix(document, "aria-labelledby", "-build-flavor-label")
      .getAttribute("class") ?? "";
    const gmsCls = btn(document, "GMS").getAttribute("class") ?? "";
    const vanillaCls = btn(document, "Vanilla").getAttribute("class") ?? "";
    assert.deepEqual([btn(document, "GMS").getAttribute("aria-pressed"),
      btn(document, "Vanilla").getAttribute("aria-pressed"),
      variantGroupCls.includes("gap-[2px]"), variantGroupCls.includes("bg-white/[0.04]"),
      gmsCls.includes("rounded-full"), vanillaCls.includes("rounded-e-full"),
      document.body.textContent.includes("Variant"), spanCount(document, "OFFICIAL"),
      document.body.textContent.includes("0 B"), fileCls.includes("wrap-anywhere"),
      fileCls.includes("break-words"), fileCls.includes("break-all")],
    ["true", "false", true, false, true, true, true, 0, false, true, false, false]);
    btn(document, "Vanilla").click();
    const releaseGroup = elBySuffix(document, "aria-labelledby", "-release-build-label");
    assert.ok(releaseGroup.hasAttribute("data-lenis-prevent"));
    asHtmlElement(releaseGroup.querySelectorAll("button")[1] ?? null, "older").click();
    const sameNameSecond: OtaReleaseEntry = { ...RELEASE, id: "rel-second" };
    mount(root, log, {
      bundle: makeBundle([RELEASE, sameNameSecond], []),
      selectedRelease: sameNameSecond,
    });
    const dupButtons = elBySuffix(document, "aria-labelledby", "-release-build-label")
      .querySelectorAll("button");
    assert.deepEqual(
      dupButtons.map((b) => b.getAttribute("aria-pressed")),
      ["false", "true"],
    );
    mount(root, log, { selectedRelease: older, customReleaseOverride: RELEASE });
    assert.equal(spanCount(document, "Custom URL"), 1);
    btn(document, "Clear").click();
    mount(root, log, {
      selectedDevice: {
        ...DEVICE,
        ota: { gms: "https://example.org/gms.json", vanilla: "https://example.org/vanilla.json" },
      },
      bundle: makeBundle([], [RELEASE]),
      selectedRelease: null,
      flavor: "GMS",
    });
    const switchBtn = btn(document, "Switch to Vanilla");
    assert.equal(switchBtn.getAttribute("aria-pressed"), null);
    switchBtn.click();
    mount(root, log, { bundle: makeBundle([], [RELEASE]), flavor: "VANILLA" });
    assert.equal(document.querySelectorAll("button").some((b) => b.textContent.includes("Switch")),
      false);
    mount(root, log, { flavor: "VANILLA" }, "clean", true);
    btn(document, "GMS").click();
    assert.deepEqual([btn(document, "GMS").disabled, log],
      [true, ["flavor:VANILLA", "rel:2.7", "custom:null", "flavor:VANILLA"]]);
  });
  it("collapses advanced options by default and reveals slot select and wipe super", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mount(root, log, { profile: MULTI_PROFILE });
    const toggle = btn(document, "Advanced options");
    assert.deepEqual([toggle.getAttribute("aria-expanded"), toggle.getAttribute("aria-controls"),
      findBySuffix(document, "id", "-partition-slot-select"),
      findBySuffix(document, "id", "-wipe-super-toggle")], ["false", null, null, null]);
    toggle.click();
    const panelId = toggle.getAttribute("aria-controls");
    const select = elBySuffix(document, "id", "-partition-slot-select");
    const opts = select.querySelectorAll("option").map((n) => n.textContent.trim());
    assert.deepEqual([toggle.getAttribute("aria-expanded"), Boolean(panelId),
      Boolean(panelId && document.querySelector(`[id="${panelId}"]`)), opts,
      document.body.textContent.includes("Wipe super partition"),
      document.body.textContent.includes("Recommended when coming from stock OS.")],
    ["true", true, true,
      ["Auto (recommended)", "Active slot", "Both slots (A & B)", "Slot A", "Slot B"],
      true, true]);
    changeSelect(select, "a");
    elBySuffix(document, "id", "-wipe-super-toggle").click();
    toggle.click();
    assert.deepEqual([toggle.getAttribute("aria-expanded"), toggle.getAttribute("aria-controls"),
      findBySuffix(document, "id", "-partition-slot-select"), log],
    ["false", null, null, ["slot:a", "wipe:true"]]);
  });
  it("prefers local images, matches CDN, auto-opens active options, and updates badges", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    const localInit: LocalPackageSelection = { file: new File([new Uint8Array(4096)], "boot.img"),
      type: "partition-image", partitionName: "init_boot" };
    const cdn = { BOOT_VERSIONED: CDN_BOOT, init_boot: CDN_INIT };
    mount(root, log, { profile: MULTI_PROFILE, slotOverride: "b", localPackages: [localInit],
      selectedRelease: { ...RELEASE, firmware_filename: "   " },
      bundle: makeBundle([RELEASE], [RELEASE], cdn) });
    const text = document.body.textContent;
    assert.deepEqual([text.includes("Local file ready · 4.0 KB"), text.includes("8.0 KB"),
      text.includes("Available · 64.0 KB"), spanCount(document, "Slot B"),
      spanCount(document, "All slots"),
      text.includes("Not hosted here. Add vendor_boot.img under Local files"),
      text.includes("axion-2.8-NIGHTLY-20260101-OFFICIAL-GMS-cheetah-firmware-ota.zip")],
    [true, false, true, 3, 0, true, true]);
    elBySuffix(document, "id", "-wipe-super-toggle").click();
    elBySuffix(document, "id", "-clean-include-firmware").click();
    changeSelect(elBySuffix(document, "id", "-partition-slot-select"), "a");
    mount(root, log, { profile: MULTI_PROFILE, effectiveTopology: "a-only-dynamic" });
    assert.deepEqual([findBySuffix(document, "id", "-partition-slot-select"),
      spanCount(document, "Single slot"), log], [null, 3, ["wipe:true", "fw:true", "slot:a"]]);
  });
  it("gates target slot, wipe super, and delta firmware in clean mode", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mount(root, log, { profile: getDeviceFlashProfile("avicii"), effectiveTopology: "ab-vab",
      wipeSuper: true, slotOverride: "b" });
    assert.deepEqual([document.body.textContent.includes("does not need separate boot images"),
      findBySuffix(document, "id", "-partition-slot-select")], [true, null]);
    mount(root, log, { effectiveTopology: "samsung-recovery-only",
      wipeSuper: true, slotOverride: "b" });
    assert.deepEqual([findBySuffix(document, "id", "-partition-slot-select"),
      findBySuffix(document, "id", "-wipe-super-toggle")], [null, null]);
    mount(root, log, { effectiveTopology: "ab-legacy", wipeSuper: true,
      selectedRelease: { ...RELEASE, firmware_is_delta: true } });
    assert.deepEqual([findBySuffix(document, "id", "-wipe-super-toggle"),
      findBySuffix(document, "id", "-clean-include-firmware")], [null, null]);
    mount(root, log, { selectedRelease: { ...RELEASE, firmware_pre_incremental: "20260101" } });
    assert.equal(findBySuffix(document, "id", "-clean-include-firmware"), null);
  });
  it("handles delta matching, failedDeltaIds, product/sideload matching, and warnings", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mount(root, log, { liveDevice: makeLive("cheetah") }, "ota-update");
    assert.ok(document.body.textContent.includes("Incremental update"));
    assert.ok(document.body.textContent.includes("Available"));
    elBySuffix(document, "id", "-prefer-delta-toggle").click();
    elBySuffix(document, "id", "-include-firmware-toggle").click();
    mount(root, log, { liveDevice: makeLive("cheetah"),
      failedDeltaIds: new Set([RELEASE.delta_id ?? ""]) }, "ota-update");
    assert.deepEqual([document.body.textContent.includes("Delta update failed earlier"),
      elBySuffix(document, "id", "-prefer-delta-toggle").disabled], [true, true]);
    mount(root, log, { liveDevice: { ...makeLive("cheetah"), codename: "", product: "cheetah" } },
      "ota-update");
    assert.equal(document.querySelectorAll('[role="status"]').length, 0);
    mount(root, log, { liveDevice: { ...makeLive("cheetah"), mode: "adb-sideload", codename: "",
      product: "" } }, "ota-update");
    assert.equal(document.querySelectorAll('[role="status"]').length, 0);
    mount(root, log, { liveDevice: { ...makeLive("panther"), codename: "", product: "panther" } },
      "ota-update");
    const status = document.querySelectorAll('[role="status"]').map((n) => n.textContent).join(" ");
    assert.deepEqual([status.includes("Connected phone (panther) does not match cheetah."), log],
      [true, ["delta:false", "fw:true"]]);
  });
  it("announces variant mismatch, major upgrade, and downgrade warnings with status role", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mount(root, log, { selectedRelease: { ...RELEASE, delta_url: undefined, size: 0 },
      liveDevice: makeLive("cheetah", { "ro.axion.build.flavor": "VANILLA",
        "ro.axion.build.version": "1.9", "ro.build.date.utc": String(RELEASE.datetime) }),
    }, "ota-update");
    const banners = document.querySelectorAll('[role="status"]').map((n) => n.textContent);
    const joined = banners.join(" ");
    assert.deepEqual([banners.length, joined.includes("VANILLA variant"),
      joined.includes("Major version update (1.9 to 2.8). Back up your data first."),
      joined.includes("Selected build is not newer than what is installed."),
      document.body.textContent.includes("No delta update is available for this build."),
      document.body.textContent.includes("0 B")], [3, true, true, true, true, false]);
  });
  it("handles null bundle without stuck loading skeleton and clean fallback ARIA", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mount(root, log, { selectedDevice: null });
    assert.ok(document.body.textContent.includes(
      "No official builds are available for this phone."
    ));
    assert.equal(document.body.textContent.includes("Choose a device above"), false);
    const localBtn = btn(document, "Use local files instead");
    const localCls = (localBtn.getAttribute("class") ?? "").split(/\s+/);
    assert.deepEqual([localBtn.getAttribute("aria-pressed"),
      localCls.includes("whitespace-normal"), localCls.includes("sm:whitespace-nowrap"),
      localCls.includes("whitespace-nowrap"), localCls.includes("text-center")],
    [null, true, true, false, true]);
    localBtn.click();
    mount(root, log, { bundle: null, bundleLoading: true, selectedRelease: null });
    assert.ok(document.querySelector('[aria-busy="true"]'));
    mount(root, log, { bundle: null, bundleLoading: false, selectedRelease: null });
    const [cdnBtn, pkgBtn] = [btn(document, "Browse Snapshots"), btn(document, "Use Local files")];
    assert.deepEqual([document.querySelector('[aria-busy="true"]'),
      cdnBtn.getAttribute("aria-pressed"), pkgBtn.getAttribute("aria-pressed")],
    [null, null, null]);
    cdnBtn.click();
    pkgBtn.click();
    const customRel: OtaReleaseEntry = { ...RELEASE, version: "3.1",
      filename: "axion-custom.zip", delta_url: undefined };
    mount(root, log, { bundle: null, bundleLoading: false, selectedRelease: null,
      customReleaseOverride: customRel });
    const txt1 = document.body.textContent;
    btn(document, "Clear").click();
    mount(root, log, { selectedRelease: RELEASE, customReleaseOverride: customRel,
      liveDevice: makeLive("cheetah") }, "ota-update");
    const txt2 = document.body.textContent;
    assert.deepEqual([document.querySelector('[aria-busy="true"]'), txt1.includes("Custom URL"),
      txt1.includes("axion-custom.zip"), txt2.includes("axion-custom.zip"),
      txt2.includes(RELEASE.filename), txt2.includes("No delta update is available for this build"),
      log], [null, true, true, true, false, true,
      ["mode:local-package", "mode:cdn-snapshot", "mode:local-package", "custom:null"]]);
  });
  it("disables advanced disclosure, attenuates locked switches, and connects fallbacks", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mount(root, log, { profile: MULTI_PROFILE, includeFirmwareOta: true }, "clean", true);
    const toggle = btn(document, "Advanced options");
    toggle.click();
    const fwSwitch = elBySuffix(document, "id", "-clean-include-firmware");
    const fwId = fwSwitch.getAttribute("id") ?? "";
    const fwSpans = fwSwitch.querySelectorAll("span").map((s) => s.getAttribute("class") ?? "");
    const disLbl = (el(document, `label[for="${fwId}"]`)
      .getAttribute("class") ?? "").split(/\s+/);
    assert.deepEqual([
      toggle.disabled,
      toggle.getAttribute("aria-expanded"),
      fwSwitch.disabled,
      fwSpans[0]?.includes("bg-[var(--color-flasher-surface)]"),
      fwSpans[0]?.includes("var(--color-flasher-primary)"),
      fwSpans[1]?.includes("bg-[var(--color-flasher-disabled-text)]"),
      disLbl.includes("text-white/60"),
      disLbl.includes("text-white"),
      disLbl.includes("cursor-not-allowed"),
    ], [true, "false", true, true, false, true, true, false, true]);
    mount(root, log, { profile: MULTI_PROFILE, includeFirmwareOta: true }, "clean", false);
    const enSwitch = elBySuffix(document, "id", "-clean-include-firmware");
    const enLbl = (el(document, `label[for="${enSwitch.getAttribute("id") ?? ""}"]`)
      .getAttribute("class") ?? "").split(/\s+/);
    assert.deepEqual([enLbl.includes("text-white"), enLbl.includes("text-white/60"),
      enLbl.includes("cursor-pointer")], [true, false, true]);
    mount(root, log, { bundle: null, bundleLoading: false, selectedRelease: null });
    const cdnBtn = btn(document, "Browse Snapshots");
    const localBtn = btn(document, "Use Local files");
    const pairCls = asHtmlElement(cdnBtn.parentNode, "fallback group").getAttribute("class") ?? "";
    assert.deepEqual([pairCls.includes("gap-[2px]"),
      (cdnBtn.getAttribute("class") ?? "").includes("rounded-s-full"),
      (localBtn.getAttribute("class") ?? "").includes("rounded-e-full")], [true, true, true]);
  });
});
