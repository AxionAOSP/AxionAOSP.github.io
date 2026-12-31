// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Root } from "react-dom/client";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  CdnFileEntry, DeviceReleaseBundle, FlashMode, LiveDeviceInfo, LocalPackageSelection,
  OfficialDeviceSummary, OtaReleaseEntry,
} from "@/lib/flasher/types";
import ModeAndReleasePanelDefault, {
  ModeAndReleasePanel, type ModeAndReleasePanelProps,
} from "./ModeAndReleasePanel";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, pressKey, renderInAct,
  type TestHtmlElement, type TestNode,
} from "./domTestHarness";

const DEVICE: OfficialDeviceSummary = {
  codename: "cheetah", name: "Pixel 7 Pro", brand: "Google", status: "active",
  maintainer_ids: ["maint"],
};
const PROFILE = getDeviceFlashProfile("cheetah");
const SAMSUNG_PROFILE = getDeviceFlashProfile("a52sxq");
const RELEASE: OtaReleaseEntry = {
  datetime: 1767225600, filename: "axion-2.8-NIGHTLY-20260101-OFFICIAL-GMS-cheetah.zip",
  id: "0123456789abcdef0123456789abcdef", romtype: "OFFICIAL", size: 2147483648,
  url: "https://cdn.axionos.org/cheetah/full.zip", version: "2.8", pre_incremental: "20260101",
  delta_id: "fedcba9876543210fedcba9876543210", delta_size: 268435456,
  delta_url: "https://cdn.axionos.org/cheetah/delta.zip",
};
const CDN_SNAPSHOT: CdnFileEntry = {
  name: "axion-2.8-GMS-cheetah.zip", size: 2 * 1024 ** 3,
  checksum: "0123456789abcdef0123456789abcdef", downloads: 12, date: "2026-01-01",
  url: "/cheetah/axion-2.8-GMS-cheetah.zip",
  absoluteUrl: "https://cdn.axionos.org/cheetah/axion-2.8-GMS-cheetah.zip",
  type: "full-ota", flavor: "GMS", version: "2.8",
};
const BUNDLE: DeviceReleaseBundle = {
  device: DEVICE, profile: PROFILE, gmsReleases: [RELEASE], vanillaReleases: [RELEASE],
  cdnFiles: [CDN_SNAPSHOT], cdnSnapshots: [CDN_SNAPSHOT], cdnDeltaPackages: [],
  cdnFirmwarePackages: [], cdnFastbootPackages: [], cdnPartitionImages: {},
  cdnError: null,
};
const LOCAL_PKG: LocalPackageSelection = {
  file: new File([new Uint8Array(4096)], "boot.img"), type: "partition-image",
  partitionName: "boot",
};

function makeLive(codename: string, extra?: Partial<LiveDeviceInfo>): LiveDeviceInfo {
  const base = buildLiveDeviceInfoFromProps("adb-device", "SER001", {
    "ro.product.device": codename, "ro.axion.build.version": "2.7",
    "ro.axion.build.flavor": "GMS", "ro.axion.releasetype": "OFFICIAL",
    "ro.build.version.incremental": "20260101",
  });
  return { ...base, ...extra };
}

function mountPanel(
  root: Root, log: string[], overrides?: Partial<ModeAndReleasePanelProps>
): void {
  const rec = (tag: string) => (val: unknown) => {
    log.push(`${tag}:${String(val)}`);
  };
  renderInAct(
    root,
    <ModeAndReleasePanel
      mode="clean" onModeChange={rec("mode")} selectedDevice={DEVICE} profile={PROFILE}
      liveDevice={null} bundle={BUNDLE} bundleLoading={false} flavor="GMS"
      onFlavorChange={rec("flavor")} selectedRelease={RELEASE}
      onSelectRelease={(rel) => log.push(`rel:${rel.version}`)} customReleaseOverride={null}
      onCustomReleaseChange={(rel) => log.push(`custom:${rel ? rel.version : "null"}`)}
      preferDelta onPreferDeltaChange={rec("delta")} includeFirmwareOta={false}
      onIncludeFirmwareOtaChange={rec("fw")} wipeSuper={false} onWipeSuperChange={rec("wipe")}
      slotOverride="auto" onSlotOverrideChange={rec("slot")} selectedCdnFile={null}
      onSelectCdnFile={(file) => log.push(`cdn:${file.name}`)} localPackages={[LOCAL_PKG]}
      onLocalPackagesChange={() => log.push("local:update")} failedDeltaIds={new Set()}
      onRefreshBundle={() => log.push("refresh")} disabled={false} {...overrides}
    />
  );
}

function getTabs(node: TestNode): TestHtmlElement[] {
  return node
    .querySelectorAll('[role="tab"]')
    .map((entry, idx) => asHtmlElement(entry, `tab-${idx}`));
}

function findButton(node: TestNode, label: string): TestHtmlElement {
  const match =
    node.querySelectorAll("button").find((el) => el.textContent.trim().includes(label)) ?? null;
  return asHtmlElement(match, `button ${label}`);
}

describe("ModeAndReleasePanel", () => {
  afterEach(cleanupActiveTestDom);

  it("exports named and default components with WAI-ARIA tablist semantics", () => {
    assert.equal(ModeAndReleasePanel, ModeAndReleasePanelDefault);
    const { document, root } = installTestDom();
    const modes: readonly FlashMode[] = ["clean", "ota-update", "cdn-snapshot", "local-package"];
    for (let activeIdx = 0; activeIdx < modes.length; activeIdx += 1) {
      mountPanel(root, [], { mode: modes[activeIdx] });
      const section = asHtmlElement(document.querySelector("section"), "section");
      const heading = asHtmlElement(document.querySelector("h2"), "heading");
      const tablist = asHtmlElement(document.querySelector('[role="tablist"]'), "tablist");
      const tabpanel = asHtmlElement(document.querySelector('[role="tabpanel"]'), "tabpanel");
      const tabs = getTabs(document);
      const panelId = tabpanel.getAttribute("id");
      const activeId = tabs[activeIdx].getAttribute("id");
      const tablistCls = tablist.getAttribute("class") ?? "";
      assert.equal(section.getAttribute("aria-labelledby"), heading.getAttribute("id"));
      assert.equal(heading.textContent.trim(), "Build");
      assert.ok((heading.getAttribute("class") ?? "").includes("text-base"));
      assert.equal(tablist.getAttribute("aria-orientation"), "horizontal");
      assert.ok(tablistCls.includes("grid-cols-2") && tablistCls.includes("sm:grid-cols-4"));
      assert.ok(tablistCls.includes("gap-[2px]") && !tablistCls.includes("bg-white/[0.04]"));
      assert.deepEqual(tabs.map((tab) => tab.textContent.trim()), [
        "Clean install", "Update", "Snapshots", "Local files",
      ]);
      assert.ok(panelId && tabpanel.getAttribute("aria-labelledby") === activeId);
      for (let i = 0; i < tabs.length; i += 1) {
        const cls = tabs[i].getAttribute("class") ?? "";
        assert.deepEqual([
          tabs[i].getAttribute("type"), tabs[i].getAttribute("aria-pressed"),
          tabs[i].getAttribute("aria-controls"), tabs[i].getAttribute("aria-selected"),
          tabs[i].getAttribute("tabindex"),
        ], ["button", null, panelId, i === activeIdx ? "true" : "false",
          i === activeIdx ? "0" : "-1"]);
        assert.ok(cls.includes("min-h-12") && cls.includes("min-w-0") &&
          cls.includes("text-center") && cls.includes("leading-tight"));
        assert.equal(cls.includes("whitespace-nowrap"), false);
        assert.equal(
          cls.includes("rounded-full") && cls.includes("bg-[var(--color-flasher-primary)]"),
          i === activeIdx
        );
        assert.equal(cls.includes("sm:rounded-s-full"), i !== activeIdx && i === 0);
        assert.equal(cls.includes("sm:rounded-e-full"), i !== activeIdx && i === 3);
      }
    }
  });

  it("renders all four mode panels and forwards mode-specific callbacks", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mountPanel(root, log, { mode: "clean" });
    assert.ok(document.body.textContent.includes("Required boot images"));
    findButton(document, "Vanilla").click();
    mountPanel(root, log, { mode: "ota-update", liveDevice: makeLive("cheetah") });
    assert.ok(document.body.textContent.includes("Incremental update"));
    assert.ok(document.body.textContent.includes("Available"));
    mountPanel(root, log, { mode: "cdn-snapshot", customReleaseOverride: RELEASE });
    assert.ok(document.body.textContent.includes("Load custom release URL"));
    findButton(document, CDN_SNAPSHOT.name).click();
    findButton(document, "Use for update").click();
    mountPanel(root, log, { mode: "local-package" });
    assert.ok(document.body.textContent.includes("Drop .zip or .img files here"));
    assert.ok(document.body.textContent.includes("Selected files (1)"));
    findButton(document, "Clear all").click();
    assert.deepEqual(log, [
      "flavor:VANILLA", `cdn:${CDN_SNAPSHOT.name}`, "mode:ota-update", "local:update",
    ]);
  });

  it("switches modes via click and keyboard arrows while ignoring active clicks", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mountPanel(root, log, { mode: "clean" });
    const tabs = getTabs(document);
    tabs[0].click();
    tabs[2].click();
    tabs[0].focus();
    assert.equal(pressKey(tabs[0], "ArrowRight").defaultPrevented, true);
    assert.equal(document.activeElement, tabs[1]);
    assert.equal(pressKey(tabs[0], "ArrowLeft").defaultPrevented, true);
    assert.equal(document.activeElement, tabs[3]);
    assert.equal(pressKey(tabs[1], "End").defaultPrevented, true);
    assert.equal(document.activeElement, tabs[3]);
    assert.equal(pressKey(tabs[0], "ArrowRight", { altKey: true }).defaultPrevented, false);
    assert.equal(pressKey(tabs[0], "ArrowLeft", { ctrlKey: true }).defaultPrevented, false);
    assert.equal(pressKey(tabs[0], "ArrowRight", { shiftKey: true }).defaultPrevented, false);
    assert.equal(pressKey(tabs[0], "Enter").defaultPrevented, false);
    mountPanel(root, log, { mode: "local-package" });
    const updatedTabs = getTabs(document);
    assert.equal(pressKey(updatedTabs[3], "ArrowRight").defaultPrevented, true);
    assert.equal(document.activeElement, updatedTabs[0]);
    assert.equal(pressKey(updatedTabs[3], "Home").defaultPrevented, true);
    assert.equal(document.activeElement, updatedTabs[0]);
    assert.deepEqual(log, [
      "mode:cdn-snapshot", "mode:ota-update", "mode:local-package",
      "mode:local-package", "mode:clean", "mode:clean",
    ]);
  });

  it("blocks tab clicks, keyboard switches, and child actions while disabled", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mountPanel(root, log, { mode: "clean", disabled: true });
    const tabs = getTabs(document);
    for (const tab of tabs) {
      assert.equal(tab.disabled, true);
      assert.ok((tab.getAttribute("class") ?? "").includes("disabled:cursor-not-allowed"));
      tab.click();
    }
    assert.equal(pressKey(tabs[0], "ArrowRight").defaultPrevented, false);
    assert.equal(pressKey(tabs[0], "End").defaultPrevented, false);
    findButton(document, "Vanilla").click();
    mountPanel(root, log, {
      mode: "cdn-snapshot", disabled: true, customReleaseOverride: RELEASE,
      bundle: { ...BUNDLE, cdnError: "CDN unavailable" },
    });
    findButton(document, "Try again").click();
    findButton(document, "Use for update").click();
    mountPanel(root, log, { mode: "local-package", disabled: true });
    assert.equal(findButton(document, "Choose files").disabled, true);
    findButton(document, "Clear all").click();
    assert.deepEqual(log, []);
  });

  it("resolves effectiveTopology from matching live device while guarding edge cases", () => {
    const { document, root } = installTestDom();
    const findSlotSelect = () => document
      .querySelectorAll("select")
      .find((el) => (el.getAttribute("id") ?? "").endsWith("-partition-slot-select")) ?? null;
    mountPanel(root, [], { mode: "clean", liveDevice: null, slotOverride: "b" });
    assert.notEqual(findSlotSelect(), null);
    mountPanel(root, [], {
      mode: "clean", slotOverride: "b",
      liveDevice: makeLive("cheetah", {
        codename: "", product: "cheetah", detectedTopology: "a-only-dynamic",
      }),
    });
    assert.equal(findSlotSelect(), null);
    mountPanel(root, [], {
      mode: "clean", slotOverride: "b",
      liveDevice: makeLive("panther", { detectedTopology: "a-only-dynamic" }),
    });
    assert.notEqual(findSlotSelect(), null);
    mountPanel(root, [], {
      mode: "clean", slotOverride: "b",
      liveDevice: makeLive("cheetah", {
        mode: "disconnected", detectedTopology: "a-only-dynamic",
      }),
    });
    assert.notEqual(findSlotSelect(), null);
    mountPanel(root, [], {
      mode: "clean", profile: SAMSUNG_PROFILE, slotOverride: "b",
      liveDevice: makeLive("a52sxq", { detectedTopology: "ab-vab" }),
    });
    assert.equal(findSlotSelect(), null);
    assert.ok(document.body.textContent.includes("does not need separate boot images"));
    mountPanel(root, [], { mode: "clean", profile: null });
    assert.equal(document.body.textContent.includes("Required boot images"), false);
  });

  it("ignores disconnected live device during OTA delta matching", () => {
    const { document, root } = installTestDom();
    mountPanel(root, [], {
      mode: "ota-update",
      liveDevice: makeLive("cheetah", { mode: "disconnected" }),
    });
    assert.ok(document.body.textContent.includes("Using full update"));
    assert.ok(document.body.textContent.includes("Connect in ADB mode to check"));
  });

  it("attenuates card and disables mode tabs when hasConnectedDevice is false", () => {
    const { document, root } = installTestDom();
    const log: string[] = [];
    mountPanel(root, log, { mode: "clean", disabled: false, hasConnectedDevice: false });
    const section = asHtmlElement(document.querySelector("section"), "section");
    const heading = asHtmlElement(document.querySelector("h2"), "heading");
    assert.ok((section.getAttribute("class") ?? "").includes("border-white/[0.06]"));
    assert.ok((heading.getAttribute("class") ?? "").includes("text-white/60"));
    assert.ok(document.body.textContent.includes(
      "Connect your phone and select Check device to continue."
    ));
    assert.equal(document.body.textContent.includes("Required boot images"), false);
    const tabs = getTabs(document);
    for (const tab of tabs) {
      assert.equal(tab.disabled, true);
      tab.click();
    }
    assert.equal(pressKey(tabs[0], "ArrowRight").defaultPrevented, false);
    assert.equal(pressKey(tabs[0], "End").defaultPrevented, false);
    assert.deepEqual(log, []);
    mountPanel(root, log, { mode: "clean", disabled: false, hasConnectedDevice: true });
    assert.ok((section.getAttribute("class") ?? "").includes("border-white/10"));
    assert.ok((heading.getAttribute("class") ?? "").includes("text-white"));
    assert.equal(getTabs(document).every((tab) => !tab.disabled), true);
    assert.ok(document.body.textContent.includes("Required boot images"));
  });

  it("renders browser-support guidance when disconnected without WebUSB", () => {
    const { document, root } = installTestDom();
    mountPanel(root, [], { mode: "clean", hasConnectedDevice: false, webUsbSupported: false });
    const section = asHtmlElement(document.querySelector("section"), "section");
    const heading = asHtmlElement(document.querySelector("h2"), "heading");
    assert.ok((section.getAttribute("class") ?? "").includes("border-white/[0.06]"));
    assert.ok((heading.getAttribute("class") ?? "").includes("text-white/60"));
    assert.ok(document.body.textContent.includes("WebUSB is not available in this browser."));
    assert.equal(document.body.textContent.includes("Check device"), false);
    assert.equal(getTabs(document).every((tab) => tab.disabled), true);
    mountPanel(root, [], { mode: "clean", hasConnectedDevice: false, webUsbSupported: true });
    assert.ok(document.body.textContent.includes(
      "Connect your phone and select Check device to continue."
    ));
  });
});
