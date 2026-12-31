// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import { type Root } from "react-dom/client";
import DeviceImage from "@/components/DeviceImage";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { formatTopologyLabel, getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  DeviceFlashProfile, LiveDeviceInfo, OfficialDeviceSummary,
} from "@/lib/flasher/types";
import { DeviceInspectorSidebar, type DeviceInspectorSidebarProps } from "./DeviceInspectorSidebar";
import { M3E_PILL_PRIMARY_CLASS } from "./m3eButtonGroup";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestEvent,
  type TestDocument, type TestHtmlElement,
} from "./domTestHarness";

const noop = () => undefined;
const SAMPLE_DEVICE: OfficialDeviceSummary = {
  codename: "caiman", name: "Pixel 9 Pro", brand: "Google", status: "Active",
  maintainer_ids: ["axion-dev"],
  guide: "https://github.com/AxionAOSP/official_devices/blob/main/guides/caiman.md",
  support_group: "https://t.me/axion_caiman",
};
const SAMPLE_PROFILE: DeviceFlashProfile = {
  ...getDeviceFlashProfile("caiman"),
  bootstrapPartitions: getDeviceFlashProfile("Galaxian").bootstrapPartitions,
  notes: getDeviceFlashProfile("kebab").notes,
};
const SAMPLE_LIVE: LiveDeviceInfo = {
  ...buildLiveDeviceInfoFromProps("fastboot", "SN42CAIMAN", {
    "ro.product.device": "caiman", "ro.boot.slot_suffix": "_b", "ro.build.ab_update": "true",
    "ro.boot.dynamic_partitions": "true", "ro.virtual_ab.enabled": "true",
    "ro.boot.flash.locked": "0", "ro.axion.display.version": "AxionOS 2.1",
    "ro.axion.build.flavor": "GMS", "ro.build.version.incremental": "20261220.001",
  }),
  maxDownloadSize: 268435456, snapshotUpdateStatus: "snapshotted",
};
const BASE_PROPS: DeviceInspectorSidebarProps = {
  liveDevice: null, profile: SAMPLE_PROFILE, selectedDevice: SAMPLE_DEVICE,
  isConnecting: false, isRunning: false, webUsbSupported: true, awaitingAdbAuth: false,
  onConnectUsb: noop, onCancelSnapshot: noop,
};
const FORBIDDEN_REBOOT_LABELS: Record<string, true> = {
  Bootloader: true, Fastbootd: true, Recovery: true, Sideload: true, System: true,
};
const renderSidebar = (root: Root, overrides?: Partial<DeviceInspectorSidebarProps>) =>
  renderInAct(root, <DeviceInspectorSidebar {...BASE_PROPS} {...overrides} />);
const findButton = (doc: TestDocument, label: string): TestHtmlElement => asHtmlElement(
  doc.querySelectorAll("button").find((el) => el.textContent.trim() === label) ?? null, label
);
function assertNoRebootControls(doc: TestDocument): void {
  assert.equal(doc.body.textContent.includes("Reboot to"), false);
  assert.equal(
    doc.querySelectorAll("button")
      .some((el) => Object.hasOwn(FORBIDDEN_REBOOT_LABELS, el.textContent.trim())),
    false
  );
}

function getSpecValue(doc: TestDocument, label: string): string | null {
  for (const list of doc.querySelectorAll("dl")) {
    const row = list.querySelectorAll("div").find(
      (el) => el.querySelector("dt")?.textContent.trim() === label
    );
    if (row) {
      return row.querySelector("dd")?.textContent.trim() ?? null;
    }
  }
  return null;
}

describe("DeviceInspectorSidebar", () => {
  afterEach(cleanupActiveTestDom);

  it("renders Unsupported default heading, mascot icon, and Check device CTA", () => {
    const { document, root } = installTestDom();
    let connectCount = 0;
    renderSidebar(root, { selectedDevice: null, onConnectUsb: () => void (connectCount += 1) });
    const h2s = document.querySelectorAll("h2");
    assert.deepEqual(h2s.map((el) => el.textContent.trim()), ["Unsupported"]);
    assert.equal(document.body.textContent.includes("Install guide"), false);
    const titleCls = h2s[0].getAttribute("class") ?? "";
    assert.ok(titleCls.includes("text-lg") && titleCls.includes("text-start"));
    const mascot = document.querySelector('[data-phone-mascot]');
    assert.equal(mascot?.getAttribute("aria-hidden"), "true");
    assert.equal(mascot?.getAttribute("data-phone-mascot"), "disconnected");
    assert.ok((mascot?.getAttribute("class") ?? "").includes("opacity-55"));
    assert.equal(document.querySelector("img"), null);
    const expectedNote =
      "Make sure your device's bootloader is unlocked and connected to fastboot or recovery " +
      "with adb/fastboot enabled.";
    assert.equal(document.querySelector("p")?.textContent.trim(), expectedNote);
    const checkBtn = findButton(document, "Check device");
    const cls = checkBtn.getAttribute("class") ?? "";
    assert.equal(checkBtn.getAttribute("type"), "button");
    assert.ok(cls.includes("rounded-full") && cls.includes("bg-[var(--color-flasher-primary)]") &&
      cls.includes("whitespace-normal") && cls.includes("sm:whitespace-nowrap"));
    checkBtn.click();
    assert.equal(connectCount, 1);
    renderSidebar(root, { selectedDevice: null, isConnecting: true });
    const busyBtn = findButton(document, "Checking device...");
    assert.equal(busyBtn.disabled, true);
    renderSidebar(root, { selectedDevice: null, webUsbSupported: false });
    assert.ok(document.body.textContent.includes("Use Chrome, Edge, or Brave to flash over USB."));
    assert.ok(document.body.textContent.includes(expectedNote));
    assert.equal(document.querySelectorAll("button").some(
      (el) => el.textContent.trim() === "Check device"
    ), false);
  });

  it("persists selectedDevice details, photo, and fallback while disconnected", () => {
    const { document, root } = installTestDom();
    renderSidebar(root, { liveDevice: null, selectedDevice: SAMPLE_DEVICE });
    assert.equal(document.querySelector("h2")?.textContent.trim(), "Pixel 9 Pro");
    assert.deepEqual(
      document.querySelectorAll("p").slice(0, 2).map((el) => el.textContent.trim()),
      ["caiman", "Device not connected"]
    );
    const photo = document.querySelector("img");
    assert.equal(photo?.getAttribute("alt"), "Pixel 9 Pro");
    assert.ok((photo?.getAttribute("src") ?? "").includes("/OTA/Banners/devices/caiman.webp"));
    act(() => void photo?.dispatchEvent(new TestEvent("error")));
    assert.equal(document.querySelector("img"), null);
    const mascot = document.querySelector('[data-phone-mascot]');
    assert.equal(mascot?.getAttribute("data-phone-mascot"), "disconnected");
    assert.ok((mascot?.getAttribute("class") ?? "").includes("opacity-55"));
    findButton(document, "Check device");
    renderSidebar(root, { liveDevice: { ...SAMPLE_LIVE, mode: "disconnected" } });
    assert.equal(document.querySelector("h2")?.textContent.trim(), "Pixel 9 Pro");
    assert.ok(document.body.textContent.includes("Device not connected"));
    renderSidebar(root, { liveDevice: SAMPLE_LIVE });
    assert.equal(document.body.textContent.includes("Device not connected"), false);
  });

  it("shows official name and DeviceImage when matched, or Unsupported mascot when unofficial",
    () => {
      const { document, root } = installTestDom();
      const cheetah: OfficialDeviceSummary = {
        ...SAMPLE_DEVICE, codename: "cheetah", name: "Pixel 7 Pro",
        images: { banner: "https://cdn.example.com/cheetah-banner.webp" },
      };
      renderSidebar(root, {
        liveDevice: { ...SAMPLE_LIVE, codename: "cheetah", product: "cheetah" },
        selectedDevice: cheetah,
        deviceImages: { cheetah: "https://cdn.example.com/cheetah.png" },
      });
      assert.equal(document.querySelector("h2")?.textContent.trim(), "Pixel 7 Pro");
      assert.equal(document.querySelector("p")?.textContent.trim(), "cheetah");
      assert.equal(document.body.textContent.includes("Bootloader Fastboot"), false);
      const photo = document.querySelector("img");
      assert.equal(photo?.getAttribute("alt"), "Pixel 7 Pro");
      assert.ok((photo?.getAttribute("src") ?? "").includes("/OTA/Banners/devices/cheetah.webp"));
      for (const nextSrc of [
        "https://cdn.example.com/cheetah.png", "https://cdn.example.com/cheetah-banner.webp", null,
      ]) {
        act(() => void document.querySelector("img")?.dispatchEvent(new TestEvent("error")));
        assert.equal(document.querySelector("img")?.getAttribute("src") ?? null, nextSrc);
      }
      const fallbackMascot = document.querySelector('[data-phone-mascot]');
      assert.equal(fallbackMascot?.getAttribute("data-phone-mascot"), "connected");
      assert.ok((fallbackMascot?.getAttribute("class") ?? "").includes("opacity-95"));
      renderSidebar(root, {
        liveDevice: { ...SAMPLE_LIVE, codename: "unlisted", product: "" },
        selectedDevice: cheetah,
      });
      assert.equal(document.querySelector("h2")?.textContent.trim(), "Unsupported");
      assert.equal(document.querySelector("p")?.textContent.trim(), "unlisted");
      assert.equal(document.querySelector("img"), null);
      const mascot = document.querySelector('[data-phone-mascot]');
      assert.equal(mascot?.getAttribute("data-phone-mascot"), "connected");
      assert.ok((mascot?.getAttribute("class") ?? "").includes("opacity-95"));
    });

  it("resolves catalog fallback, case-insensitive map, and image key without mode badge", () => {
    const { document, root } = installTestDom();
    const cheetah: OfficialDeviceSummary = {
      ...SAMPLE_DEVICE, codename: "cheetah", name: "Pixel 7 Pro",
    };
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, mode: "adb-device", codename: "cheetah", product: "cheetah" },
      selectedDevice: null, devices: [SAMPLE_DEVICE, cheetah],
      deviceImages: { CHEETAH: "https://cdn.example.com/cheetah-up.png" },
    });
    const heading = asHtmlElement(document.querySelector("h2"), "device heading");
    assert.equal(heading.textContent.trim(), "Pixel 7 Pro");
    const headerCls = asHtmlElement(heading.parentNode ?? null, "card header")
      .getAttribute("class") ?? "";
    assert.ok(headerCls.includes("px-1") && headerCls.includes("text-start"));
    assert.equal(document.body.textContent.includes("ADB System"), false);
    act(() => void document.querySelector("img")?.dispatchEvent(new TestEvent("error")));
    assert.equal(
      document.querySelector("img")?.getAttribute("src"), "https://cdn.example.com/cheetah-up.png"
    );
    act(() => void document.querySelector("img")?.dispatchEvent(new TestEvent("error")));
    assert.equal(document.querySelector("img"), null);
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, codename: "", product: "CHEETAH" },
      selectedDevice: SAMPLE_DEVICE, devices: [SAMPLE_DEVICE, cheetah],
      deviceImages: { cheetah: "https://cdn.example.com/cheetah-v2.png" },
    });
    assert.equal(document.querySelector("h2")?.textContent.trim(), "Pixel 7 Pro");
    assert.ok((document.querySelector("img")?.getAttribute("src") ?? "")
      .includes("/OTA/Banners/devices/cheetah.webp"));
    act(() => void document.querySelector("img")?.dispatchEvent(new TestEvent("error")));
    assert.equal(
      document.querySelector("img")?.getAttribute("src"), "https://cdn.example.com/cheetah-v2.png"
    );
  });

  it("keeps DeviceImage fallback and rejects unsafe photo URLs", () => {
    const { document, root } = installTestDom();
    renderInAct(root, <DeviceImage sources={[]} alt="Fallback device" />);
    assert.equal(document.querySelector("img"), null);
    assert.ok(document.querySelector("svg") !== null);
    const cheetah: OfficialDeviceSummary = {
      ...SAMPLE_DEVICE, codename: "cheetah", name: "Pixel 7 Pro",
      images: { banner: "javascript:alert(1)", fallback: "data:image/png;base64,AA==" },
    };
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, codename: "cheetah", product: "cheetah" },
      selectedDevice: cheetah,
      deviceImages: { cheetah: "http://cdn.example.com/cheetah.png" },
    });
    assert.ok((document.querySelector("img")?.getAttribute("src") ?? "")
      .includes("/OTA/Banners/devices/cheetah.webp"));
    act(() => void document.querySelector("img")?.dispatchEvent(new TestEvent("error")));
    assert.equal(document.querySelector("img"), null);
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, codename: "cheetah", product: "cheetah" },
      selectedDevice: {
        ...cheetah,
        images: {
          banner: "https://user@cdn.example.com/banner.webp",
          fallback: "https://cdn.example.com/safe-fallback.webp",
        },
      },
      deviceImages: { cheetah: "https://user:pass@cdn.example.com/cheetah.png" },
    });
    act(() => void document.querySelector("img")?.dispatchEvent(new TestEvent("error")));
    assert.equal(
      document.querySelector("img")?.getAttribute("src"),
      "https://cdn.example.com/safe-fallback.webp"
    );
  });

  it("omits Reboot to, Refresh, and Disconnect controls", () => {
    const { document, root } = installTestDom();
    renderSidebar(root, { liveDevice: SAMPLE_LIVE });
    const labels = document.querySelectorAll("button").map((el) => el.textContent.trim());
    assert.equal(labels.includes("Refresh"), false);
    assert.equal(labels.includes("Disconnect"), false);
    assertNoRebootControls(document);
    assert.ok(M3E_PILL_PRIMARY_CLASS.includes("bg-[var(--color-flasher-primary)]") &&
      M3E_PILL_PRIMARY_CLASS.includes("text-[var(--color-flasher-on-primary)]"));
  });

  it("shows primary specs by default and collapses secondary details behind toggle", () => {
    const { document, root } = installTestDom();
    const events: string[] = [];
    renderSidebar(root, {
      liveDevice: SAMPLE_LIVE, awaitingAdbAuth: true,
      onCancelSnapshot: () => void events.push("cancel-snapshot"),
    });
    const status = document.querySelector('[role="status"]')?.textContent ?? "";
    assert.ok(status.includes("Approve USB debugging on your phone"));
    assert.ok(status.includes("Tap Allow on your phone to connect."));
    assert.deepEqual(
      ["Device", "Bootloader", "Installed", "Active slot", "Pending update"]
        .map((k) => getSpecValue(document, k)),
      ["caiman", "Unlocked", "AxionOS 2.1 (GMS)", "B", "snapshotted"]
    );
    assert.equal(getSpecValue(document, "Serial"), null);
    assert.equal(getSpecValue(document, "Build ID"), null);
    const moreBtn = findButton(document, "More details");
    assert.equal(moreBtn.getAttribute("aria-expanded"), "false");
    moreBtn.click();
    assert.equal(moreBtn.getAttribute("aria-expanded"), "true");
    assert.deepEqual(
      ["Serial", "Partition layout", "Slots", "Build ID", "Max transfer"]
        .map((k) => getSpecValue(document, k)),
      ["SN42CAIMAN", formatTopologyLabel("ab-vab"), "2", "20261220.001", "256.0 MB"]
    );
    assertNoRebootControls(document);
    findButton(document, "Cancel pending update").click();
    assert.deepEqual(events, ["cancel-snapshot"]);
  });

  it("hides optional rows when inactive and guards non-finite slot and transfer specs", () => {
    const { document, root } = installTestDom();
    renderSidebar(root, {
      liveDevice: {
        ...SAMPLE_LIVE, detectedTopology: "a-only-dynamic", slotCount: 1,
        currentSlot: null, snapshotUpdateStatus: null,
      },
      profile: { ...SAMPLE_PROFILE, topology: "a-only-dynamic" },
    });
    assert.equal(getSpecValue(document, "Active slot"), null);
    assert.equal(getSpecValue(document, "Pending update"), null);
    assert.equal(document.querySelectorAll("button").some(
      (el) => el.textContent.trim() === "Cancel pending update"
    ), false);
    findButton(document, "More details").click();
    assert.equal(getSpecValue(document, "Slots"), "Single");
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, slotCount: Infinity, maxDownloadSize: Infinity },
    });
    assert.deepEqual(
      [getSpecValue(document, "Slots"), getSpecValue(document, "Max transfer")],
      ["Single", "Unavailable"]
    );
    renderSidebar(root, { liveDevice: { ...SAMPLE_LIVE, mode: "disconnected" } });
    assert.equal(findButton(document, "Check device").textContent.trim(), "Check device");
  });

  it("resolves samsung-recovery-only layout and omits reboot buttons across modes", () => {
    const { document, root } = installTestDom();
    const samsungAdb = buildLiveDeviceInfoFromProps("adb-device", "SNSAM", {
      "ro.product.manufacturer": "samsung", "ro.product.device": "unknown_sam",
    });
    renderSidebar(root, { liveDevice: samsungAdb, profile: null });
    assertNoRebootControls(document);
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, mode: "adb-recovery" },
      profile: { ...SAMPLE_PROFILE, supportsFastboot: false },
    });
    assertNoRebootControls(document);
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, mode: "adb-device", codename: "a52sxq",
        detectedTopology: "unknown" }, profile: null,
    });
    findButton(document, "More details").click();
    assert.equal(
      getSpecValue(document, "Partition layout"), formatTopologyLabel("samsung-recovery-only")
    );
    assertNoRebootControls(document);
    renderSidebar(root, { liveDevice: { ...SAMPLE_LIVE, mode: "adb-sideload" } });
    assertNoRebootControls(document);
    assert.equal(
      document.body.textContent.includes("unavailable while the device is in sideload"), false
    );
  });

  it("resolves live device profile when selected profile mismatches USB device", () => {
    const { document, root } = installTestDom();
    const xagaLive: LiveDeviceInfo = {
      ...SAMPLE_LIVE, mode: "fastboot", codename: "xaga", product: "xaga",
      detectedTopology: "unknown",
    };
    renderSidebar(root, { liveDevice: xagaLive, profile: getDeviceFlashProfile("alioth") });
    findButton(document, "More details").click();
    assert.equal(getSpecValue(document, "Partition layout"), formatTopologyLabel("ab-vab"));
    assertNoRebootControls(document);
    renderSidebar(root, {
      liveDevice: { ...xagaLive, codename: "", product: "XAGA" },
      profile: getDeviceFlashProfile("cheetah"),
    });
    assert.equal(getSpecValue(document, "Partition layout"), formatTopologyLabel("ab-vab"));
    assertNoRebootControls(document);
    renderSidebar(root, {
      liveDevice: { ...SAMPLE_LIVE, mode: "fastboot", codename: "unlisted", product: "",
        detectedTopology: "unknown" }, profile: SAMPLE_PROFILE,
    });
    assert.equal(getSpecValue(document, "Partition layout"), formatTopologyLabel("unknown"));
    assertNoRebootControls(document);
  });

  it("renders inline role=alert connectError while disconnected and hides when connected", () => {
    const { document, root } = installTestDom();
    const claimMsg = "Unable to claim the USB interface. Run adb kill-server and retry.";
    renderSidebar(root, { selectedDevice: null, connectError: claimMsg });
    assert.equal(document.querySelector("h2")?.textContent.trim(), "Unsupported");
    const alert = asHtmlElement(document.querySelector('[role="alert"]'), "connect error alert");
    const alertCls = alert.getAttribute("class") ?? "";
    assert.equal(alert.textContent.trim(), claimMsg);
    assert.ok(alertCls.includes("border-red-500/35") && alertCls.includes("bg-red-500/15") &&
      alertCls.includes("text-red-300"));
    const checkBtn = findButton(document, "Check device");
    const bodyChildren = checkBtn.parentNode?.children ?? [];
    assert.equal(bodyChildren.indexOf(alert), bodyChildren.indexOf(checkBtn) + 1);
    renderSidebar(root, { connectError: "   " });
    assert.equal(document.querySelector('[role="alert"]'), null);
    renderSidebar(root, { liveDevice: SAMPLE_LIVE, connectError: claimMsg });
    assert.equal(document.querySelector('[role="alert"]'), null);
  });

  it("shows mismatch alert while disconnected, prefers connectError, ignores blanks", () => {
    const { document, root } = installTestDom();
    const mismatchMsg =
      "Pixel 9 Pro not detected. Are you sure the plugged-in device is Pixel 9 Pro?";
    renderSidebar(root, {
      liveDevice: null, selectedDevice: SAMPLE_DEVICE, mismatchedDevice: "larry",
    });
    assert.equal(document.querySelector("h2")?.textContent.trim(), "Pixel 9 Pro");
    assert.deepEqual(
      document.querySelectorAll("p").slice(0, 2).map((el) => el.textContent.trim()),
      ["caiman", "Device not connected"]
    );
    const photo = document.querySelector("img");
    assert.equal(photo?.getAttribute("alt"), "Pixel 9 Pro");
    assert.ok((photo?.getAttribute("src") ?? "").includes("/OTA/Banners/devices/caiman.webp"));
    const checkBtn = findButton(document, "Check device");
    const alert = asHtmlElement(document.querySelector('[role="alert"]'), "mismatch alert");
    assert.equal(alert.textContent.trim(), mismatchMsg);
    const bodyChildren = checkBtn.parentNode?.children ?? [];
    assert.equal(bodyChildren.indexOf(alert), bodyChildren.indexOf(checkBtn) + 1);
    const claimMsg = "Unable to claim the USB interface.";
    renderSidebar(root, {
      liveDevice: null, selectedDevice: SAMPLE_DEVICE,
      mismatchedDevice: "larry", connectError: claimMsg,
    });
    assert.equal(document.querySelector('[role="alert"]')?.textContent.trim(), claimMsg);
    renderSidebar(root, {
      liveDevice: null, selectedDevice: SAMPLE_DEVICE, mismatchedDevice: "   ",
    });
    assert.equal(document.querySelector('[role="alert"]'), null);
    renderSidebar(root, { liveDevice: null, selectedDevice: null, mismatchedDevice: "larry" });
    assert.equal(
      document.querySelector('[role="alert"]')?.textContent.trim(),
      "Device not detected. Are you sure the right phone is plugged in?"
    );
  });

  it("hides sidebar scrollbar with sticky single-card layout and no glow backdrop", () => {
    const { document, root } = installTestDom();
    renderSidebar(root, { liveDevice: { ...SAMPLE_LIVE, mode: "adb-device" } });
    const aside = asHtmlElement(document.querySelector("aside"), "device sidebar");
    const cls = aside.getAttribute("class") ?? "";
    assert.ok(aside.hasAttribute("data-lenis-prevent"));
    assert.ok(cls.includes("lg:sticky") && cls.includes("lg:top-24"));
    assert.ok(cls.includes("lg:max-h-[calc(100dvh-7rem)]") && cls.includes("lg:overflow-y-auto"));
    assert.ok(cls.includes("hide-scrollbar") && !cls.includes("lg:pr-1") &&
      !cls.includes("space-y-4"));
    assert.equal(aside.querySelectorAll("section").length, 1);
    assert.equal(document.body.textContent.includes("ADB System"), false);
    assert.equal(document.body.textContent.includes("Install guide"), false);
    const imgs = document.querySelectorAll("img");
    assert.equal(imgs.length, 1);
    const stageDivs = aside.querySelectorAll("div").map((el) => el.getAttribute("class") ?? "");
    assert.equal(stageDivs.some((c) => c.includes("blur-2xl") || c.includes("gradient")), false);
  });
});
