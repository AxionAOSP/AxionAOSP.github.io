// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { OtaReleaseEntry } from "@/lib/flasher/types";
import {
  buildVersionBtnClass, FlasherToggleSwitch, formatEpochDate,
  formatFirmwareOtaDescription, formatKnownBytes, ReleaseMetaGrid,
} from "./OfficialReleaseControls";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct,
} from "./domTestHarness";

const RELEASE: OtaReleaseEntry = {
  datetime: 1764115200,
  filename: "axion-2.9-OFFICIAL-GMS-cheetah.zip",
  id: "abc123",
  romtype: "OFFICIAL",
  size: 2 * 1024 ** 3,
  version: "2.9",
  url: "https://cdn.axionos.org/cheetah/axion-2.9.zip",
  firmware_url: "https://cdn.axionos.org/cheetah/fw.zip",
  firmware_filename: "cheetah-fw.zip",
  firmware_size: 96 * 1024 ** 2,
  firmware_partitions: ["radio", "bootloader"],
};

function hasToken(className: string, token: string): boolean {
  return className.split(/\s+/).includes(token);
}

describe("OfficialReleaseControls", () => {
  afterEach(cleanupActiveTestDom);

  it("formats dates, known bytes, firmware descriptions, and conflict-free version pills", () => {
    assert.equal(formatKnownBytes(0), null);
    assert.equal(formatKnownBytes(Number.NaN), null);
    assert.equal(formatKnownBytes(2048), "2.0 KB");
    assert.equal(formatEpochDate(0), "Unknown date");
    assert.equal(formatEpochDate(1764115200), "Nov 26, 2025");
    assert.equal(
      formatFirmwareOtaDescription(RELEASE),
      "cheetah-fw.zip (96.0 MB) · Partitions: radio, bootloader",
    );
    const activeCls = buildVersionBtnClass(true);
    const idleCls = buildVersionBtnClass(false);
    for (const cls of [activeCls, idleCls]) {
      assert.equal(cls.includes("#"), false);
      assert.equal(hasToken(cls, "min-h-12"), false);
      assert.equal(hasToken(cls, "px-5"), false);
      assert.equal(hasToken(cls, "py-3"), false);
      assert.equal(hasToken(cls, "min-h-[44px]"), true);
      assert.equal(hasToken(cls, "px-3.5"), true);
      assert.equal(hasToken(cls, "py-1.5"), true);
      assert.equal(hasToken(cls, "motion-reduce:transition-none"), true);
    }
    assert.equal(activeCls.includes("var(--color-flasher-primary)"), true);
    assert.equal(idleCls.includes("var(--color-flasher-surface)"), true);
  });

  it("renders FlasherToggleSwitch with high-contrast unchecked ring, tokens, and ReleaseMetaGrid", () => {
    const { appRoot, root } = installTestDom();
    const toggled: boolean[] = [];
    const draw = (checked: boolean, disabled: boolean) => renderInAct(
      root,
      <>
        <FlasherToggleSwitch
          id="demo-toggle"
          label="Include firmware"
          desc="Flash modem images"
          checked={checked}
          disabled={disabled}
          onChange={(next) => {
            toggled.push(next);
          }}
        />
        <ReleaseMetaGrid pairs={[["Required build", "UQ1A"], ["Installed build", "AP2A"]]} />
      </>,
    );
    draw(false, false);
    const btn = asHtmlElement(appRoot.querySelector('button[role="switch"]'), "switch");
    assert.equal(btn.getAttribute("aria-checked"), "false");
    const uncheckedTrack = btn.querySelectorAll("span")[0]?.getAttribute("class") ?? "";
    assert.equal(uncheckedTrack.includes("ring-1"), true);
    assert.equal(uncheckedTrack.includes("ring-inset"), true);
    assert.equal(uncheckedTrack.includes("ring-[var(--color-flasher-disabled-text)]"), true);
    btn.click();
    assert.deepEqual(toggled, [true]);

    draw(true, false);
    const checkedTrack = appRoot.querySelector('button[role="switch"]')
      ?.querySelectorAll("span")[0]?.getAttribute("class") ?? "";
    assert.equal(checkedTrack.includes("bg-[var(--color-flasher-primary)]"), true);
    assert.equal(checkedTrack.includes("ring-1"), false);

    draw(true, true);
    const disBtn = asHtmlElement(appRoot.querySelector('button[role="switch"]'), "disabled switch");
    const spans = disBtn.querySelectorAll("span").map((el) => el.getAttribute("class") ?? "");
    assert.equal(spans[0]?.includes("bg-[var(--color-flasher-surface)]"), true);
    assert.equal(spans[1]?.includes("bg-[var(--color-flasher-disabled-text)]"), true);
    assert.equal(spans[1]?.includes("#"), false);
    assert.ok(appRoot.textContent.includes("Required build") && appRoot.textContent.includes("AP2A"));
  });
});
