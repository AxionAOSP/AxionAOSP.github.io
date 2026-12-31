// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Root } from "react-dom/client";
import { getDeviceFlashProfile } from "@/lib/flasher/deviceProfiles";
import type {
  CdnFileEntry, DeviceReleaseBundle, FlashMode, OtaReleaseEntry,
} from "@/lib/flasher/types";
import CdnSnapshotMode, { type CdnSnapshotModeProps } from "./CdnSnapshotMode";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, type TestNode,
} from "./domTestHarness";

const noop = () => undefined;

function makeFile(
  name: string,
  size: number,
  type: CdnFileEntry["type"],
  extra?: Partial<CdnFileEntry>,
): CdnFileEntry {
  return {
    name,
    size,
    checksum: "",
    downloads: 10,
    date: "2026-11-26",
    url: `/cheetah/${name}`,
    absoluteUrl: `https://cdn.axionos.org/cheetah/${name}`,
    type,
    ...extra,
  };
}

const FULL_FILE = makeFile("axion-2.9-GMS-cheetah.zip", 2 * 1024 ** 3, "full-ota", {
  checksum: "  0123456789abcdef0123456789abcdef  ",
  flavor: "GMS",
  version: "2.9",
});
const BLANK_SUM_FILE = makeFile("axion-2.9-blank.zip", 1024 ** 2, "full-ota", {
  checksum: "   ",
});
const DELTA_FILE = makeFile("axion-2.9-delta.zip", 128 * 1024 ** 2, "delta-ota", {
  date: "",
  checksum: "a".repeat(64),
});
const BOOT_FILE = makeFile("boot.img", 64 * 1024 ** 2, "partition-image", {
  checksum: "crc-1234",
});
const RELEASE: OtaReleaseEntry = {
  datetime: 1764100000,
  filename: "axion-3.0-CUSTOM-GMS-cheetah.zip",
  id: "a".repeat(32),
  romtype: "CUSTOM",
  size: 1536 * 1024 ** 2,
  version: "3.0",
  url: "https://staging.example.org/axion-3.0-CUSTOM-GMS-cheetah.zip",
};
const BUNDLE: DeviceReleaseBundle = {
  device: {
    codename: "cheetah",
    name: "Pixel 7 Pro",
    brand: "Google",
    status: "active",
    maintainer_ids: ["maint"],
  },
  profile: getDeviceFlashProfile("cheetah"),
  gmsReleases: [],
  vanillaReleases: [],
  cdnFiles: [FULL_FILE, DELTA_FILE, BOOT_FILE],
  cdnSnapshots: [FULL_FILE],
  cdnDeltaPackages: [DELTA_FILE],
  cdnFirmwarePackages: [],
  cdnFastbootPackages: [],
  cdnPartitionImages: { boot: BOOT_FILE },
  cdnError: null,
};

function renderMode(root: Root, overrides?: Partial<CdnSnapshotModeProps>): void {
  renderInAct(
    root,
    <CdnSnapshotMode
      selectedDevice={BUNDLE.device}
      bundle={BUNDLE}
      bundleLoading={false}
      selectedCdnFile={null}
      onSelectCdnFile={noop}
      customReleaseOverride={null}
      disabled={false}
      onCustomReleaseChange={noop}
      onSwitchToMode={noop}
      onRefreshBundle={noop}
      {...overrides}
    />,
  );
}

function findButton(container: TestNode, text: string) {
  const match = container.querySelectorAll("button").find((el) => el.textContent.includes(text));
  return asHtmlElement(match ?? null, text);
}

function readAlertText(container: TestNode): string {
  return asHtmlElement(container.querySelector('[role="alert"]'), "alert").textContent;
}

describe("CdnSnapshotMode", () => {
  afterEach(cleanupActiveTestDom);

  it("renders files, category grid, soft wrapping, and selects items", () => {
    const { appRoot, root } = installTestDom();
    const picked: CdnFileEntry[] = [];
    const onSelectCdnFile = (file: CdnFileEntry) => {
      picked.push(file);
    };
    renderMode(root, { onSelectCdnFile });
    const group = asHtmlElement(appRoot.querySelector('[role="group"]'), "group");
    const groupCls = group.getAttribute("class") ?? "";
    const row = findButton(appRoot, FULL_FILE.name);
    const rowCls = row.getAttribute("class") ?? "";
    const nameCls = row.querySelector("span")?.getAttribute("class") ?? "";
    const tabBtn = findButton(appRoot, "Full builds (1)");
    const tabCls = tabBtn.getAttribute("class") ?? "";
    const imgCls = findButton(appRoot, "Images (1)").getAttribute("class") ?? "";
    assert.equal(group.getAttribute("aria-label"), "File categories");
    assert.ok(groupCls.includes("grid-cols-2") && groupCls.includes("sm:grid-cols-4"));
    assert.ok(
      tabCls.includes("bg-[var(--color-flasher-primary)]") && imgCls.includes("sm:rounded-e-full"),
    );
    assert.ok(nameCls.includes("wrap-anywhere") && nameCls.includes("min-w-0"));
    assert.equal(nameCls.includes("break-words") || nameCls.includes("break-all"), false);
    assert.equal(tabBtn.getAttribute("aria-pressed"), "true");
    assert.ok(rowCls.includes("focus-visible:outline-[var(--color-flasher-primary)]"));
    assert.ok(row.textContent.includes("2.00 GB") && row.textContent.includes("MD5: 0123456789abcdef"));
    row.click();
    renderMode(root, {
      onSelectCdnFile,
      selectedCdnFile: FULL_FILE,
      bundle: { ...BUNDLE, cdnSnapshots: [FULL_FILE, BLANK_SUM_FILE] },
    });
    const selectedRow = findButton(appRoot, FULL_FILE.name);
    assert.equal(selectedRow.getAttribute("aria-pressed"), "true");
    assert.ok(
      (selectedRow.getAttribute("class") ?? "").includes("bg-[var(--color-flasher-primary)]/14"),
    );
    assert.equal(findButton(appRoot, BLANK_SUM_FILE.name).textContent.includes("Checksum:"), false);
    findButton(appRoot, "Updates (1)").click();
    const deltaRow = findButton(appRoot, DELTA_FILE.name);
    assert.ok(deltaRow.textContent.includes("128.0 MB") && deltaRow.textContent.includes("SHA-256:"));
    findButton(appRoot, "Images (1)").click();
    const bootRow = findButton(appRoot, BOOT_FILE.name);
    bootRow.click();
    assert.ok(bootRow.textContent.includes("Checksum:"));
    assert.deepEqual(picked, [FULL_FILE, BOOT_FILE]);
  });

  it("handles missing device, status skeleton, empty list, and error retry without duplicate padding", () => {
    const { appRoot, root } = installTestDom();
    let refreshes = 0;
    const onRefreshBundle = () => {
      refreshes += 1;
    };
    renderMode(root, { selectedDevice: null });
    assert.ok(
      appRoot.textContent.includes("No official snapshot files are available for this phone."),
    );
    renderMode(root, { bundleLoading: true });
    const status = asHtmlElement(
      appRoot.querySelector('[role="status"][aria-busy="true"]'),
      "loading status",
    );
    assert.equal(status.getAttribute("aria-label"), "Loading files...");
    assert.equal(findButton(appRoot, "Full builds").textContent, "Full builds");
    renderMode(root, { bundle: { ...BUNDLE, cdnSnapshots: [] } });
    assert.ok(appRoot.textContent.includes("No files in this category for cheetah."));
    renderMode(root, { bundle: null, bundleLoading: false, onRefreshBundle });
    const retryBtn = findButton(appRoot, "Try again");
    const retryCls = retryBtn.getAttribute("class") ?? "";
    assert.equal(retryCls.includes("py-1.5"), false);
    assert.equal(retryCls.includes("py-2"), true);
    retryBtn.click();
    assert.ok(readAlertText(appRoot).includes("Could not load files for this device."));
    renderMode(root, { bundle: { ...BUNDLE, cdnError: "CDN HTTP 503" }, onRefreshBundle });
    findButton(appRoot, "Try again").click();
    assert.ok(readAlertText(appRoot).includes("CDN HTTP 503"));
    assert.equal(refreshes, 2);
  });

  it("forwards custom release override callbacks and disabled state to CustomOtaJsonLoader", () => {
    const { appRoot, root } = installTestDom();
    const modes: FlashMode[] = [];
    const cleared: Array<OtaReleaseEntry | null> = [];
    let clicks = 0;
    renderMode(root, {
      disabled: true,
      customReleaseOverride: RELEASE,
      onSelectCdnFile: () => {
        clicks += 1;
      },
      onSwitchToMode: (mode) => {
        modes.push(mode);
      },
      onCustomReleaseChange: (rel) => {
        cleared.push(rel);
      },
    });
    findButton(appRoot, FULL_FILE.name).click();
    findButton(appRoot, "Clear").click();
    assert.equal(clicks, 0);
    assert.equal(cleared.length, 0);

    renderMode(root, {
      disabled: false,
      customReleaseOverride: RELEASE,
      onSwitchToMode: (mode) => {
        modes.push(mode);
      },
      onCustomReleaseChange: (rel) => {
        cleared.push(rel);
      },
    });
    findButton(appRoot, "Use for update").click();
    findButton(appRoot, "Clear").click();
    assert.deepEqual(modes, ["ota-update"]);
    assert.deepEqual(cleared, [null]);
  });
});
