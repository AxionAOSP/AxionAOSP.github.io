// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { LiveDeviceInfo, OtaMatchEvaluation, OtaReleaseEntry } from "@/lib/flasher/types";
import { OtaDeltaOptions } from "./OtaDeltaOptions";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct,
  type DomHarness,
} from "./domTestHarness";

const RELEASE: OtaReleaseEntry = {
  datetime: 1764115200,
  filename: "axion-2.9-OFFICIAL-GMS-cheetah.zip",
  id: "rel-29",
  romtype: "OFFICIAL",
  size: 2 * 1024 ** 3,
  version: "2.9",
  url: "https://cdn.axionos.org/cheetah/axion-2.9.zip",
  pre_incremental: "20261001",
  delta_url: "https://cdn.axionos.org/cheetah/delta.zip",
  delta_size: 256 * 1024 ** 2,
  delta_id: "delta-29",
  firmware_url: "https://cdn.axionos.org/cheetah/fw.zip",
  firmware_filename: "cheetah-fw.zip",
  firmware_size: 64 * 1024 ** 2,
  firmware_partitions: ["radio"],
};

const MATCHED_LIVE: LiveDeviceInfo = {
  mode: "adb-device",
  serial: "SER1",
  product: "cheetah",
  codename: "cheetah",
  bootloaderUnlocked: true,
  secure: false,
  maxDownloadSize: 256 * 1024 * 1024,
  slotCount: 2,
  currentSlot: "a",
  isUserspace: false,
  hasDynamicPartitions: true,
  isVirtualAb: true,
  snapshotUpdateStatus: "none",
  superPartitionName: "super",
  installedVersion: "2.8",
  installedDisplayVersion: "2.8",
  installedFlavor: "GMS",
  installedReleaseType: "OFFICIAL",
  installedIncremental: "20261001",
  installedBuildDateUtc: 1763000000,
  detectedTopology: "ab-vab",
  rawProperties: {},
};

const ELIGIBLE_EVAL: OtaMatchEvaluation = {
  eligibleForDelta: true,
  deltaAvailable: true,
  deltaReason: "Installed build matches the required incremental baseline.",
  deltaSavingsBytes: 1792 * 1024 ** 2,
  hasFirmwareOta: true,
  isNewerThanInstalled: true,
  isFlavorMismatch: false,
  isMajorUpgrade: false,
  recommendedType: "delta-ota",
  recommendedUrl: "https://cdn.axionos.org/cheetah/delta.zip",
  recommendedFilename: "delta.zip",
  recommendedSize: 256 * 1024 ** 2,
  recommendedMd5: "delta-29",
  fallbackFullUrl: "https://cdn.axionos.org/cheetah/axion-2.9.zip",
  fallbackFullFilename: "axion-2.9-OFFICIAL-GMS-cheetah.zip",
  fallbackFullSize: 2 * 1024 ** 3,
  fallbackFullMd5: "rel-29",
};

function findSwitchesBySuffix(root: DomHarness["appRoot"], suffix: string) {
  return Array.from(root.querySelectorAll('[role="switch"]')).filter((node) =>
    (node.getAttribute("id") ?? "").endsWith(suffix),
  );
}

describe("OtaDeltaOptions", () => {
  afterEach(cleanupActiveTestDom);

  it("renders eligible delta savings, scoped IDs, and toggle callbacks", () => {
    const { appRoot, root } = installTestDom();
    const deltaValues: boolean[] = [];
    const fwValues: boolean[] = [];
    renderInAct(
      root,
      <>
        <OtaDeltaOptions
          selectedCodename="cheetah"
          liveDevice={MATCHED_LIVE}
          matchedLive={MATCHED_LIVE}
          release={RELEASE}
          evaluation={ELIGIBLE_EVAL}
          preferDelta
          includeFirmwareOta={false}
          disabled={false}
          onPreferDeltaChange={(value) => {
            deltaValues.push(value);
          }}
          onIncludeFirmwareOtaChange={(value) => {
            fwValues.push(value);
          }}
        />
        <OtaDeltaOptions
          selectedCodename="cheetah"
          liveDevice={MATCHED_LIVE}
          matchedLive={MATCHED_LIVE}
          release={RELEASE}
          evaluation={ELIGIBLE_EVAL}
          preferDelta
          includeFirmwareOta={false}
          disabled={false}
          onPreferDeltaChange={() => undefined}
          onIncludeFirmwareOtaChange={() => undefined}
        />
      </>,
    );
    const deltaSwitches = findSwitchesBySuffix(appRoot, "-prefer-delta-toggle");
    const fwSwitches = findSwitchesBySuffix(appRoot, "-include-firmware-toggle");
    assert.equal(deltaSwitches.length, 2);
    assert.notEqual(deltaSwitches[0].getAttribute("id"), deltaSwitches[1].getAttribute("id"));
    assert.equal(fwSwitches.length, 2);
    assert.notEqual(fwSwitches[0].getAttribute("id"), fwSwitches[1].getAttribute("id"));
    assert.ok(appRoot.textContent.includes("Available"));
    assert.ok(appRoot.textContent.includes("Saves 1.75 GB"));
    asHtmlElement(deltaSwitches[0], "delta switch").click();
    asHtmlElement(fwSwitches[0], "firmware switch").click();
    assert.deepEqual(deltaValues, [false]);
    assert.deepEqual(fwValues, [true]);
  });

  it("renders warnings and ineligible delta fallback", () => {
    const { appRoot, root } = installTestDom();
    const mismatchedLive: LiveDeviceInfo = {
      ...MATCHED_LIVE,
      codename: "oriole",
      product: "oriole",
      installedFlavor: "VANILLA",
      installedVersion: "1.9",
    };
    renderInAct(
      root,
      <OtaDeltaOptions
        selectedCodename="cheetah"
        liveDevice={mismatchedLive}
        matchedLive={null}
        release={RELEASE}
        evaluation={{
          ...ELIGIBLE_EVAL,
          eligibleForDelta: false,
          deltaReason: "Installed build does not match.",
          hasFirmwareOta: false,
          isFlavorMismatch: true,
          isMajorUpgrade: true,
          isNewerThanInstalled: false,
        }}
        preferDelta
        includeFirmwareOta={false}
        disabled={false}
        onPreferDeltaChange={() => undefined}
        onIncludeFirmwareOtaChange={() => undefined}
      />,
    );
    const alerts = appRoot.querySelectorAll('[role="status"]');
    assert.equal(alerts.length, 4);
    assert.ok(appRoot.textContent.includes("Connected phone (oriole) does not match cheetah."));
    assert.ok(
      appRoot.textContent.includes("Switching between GMS and Vanilla requires a clean install."),
    );
    assert.ok(
      appRoot.textContent.includes("Major version update to 2.9. Back up your data first."),
    );
    assert.equal(appRoot.textContent.includes("undefined"), false);
    assert.equal(appRoot.textContent.includes("null"), false);
    assert.ok(appRoot.textContent.includes("Downgrading may require a clean install."));
    assert.ok(appRoot.textContent.includes("Using full update"));
    const deltaSwitches = findSwitchesBySuffix(appRoot, "-prefer-delta-toggle");
    assert.equal(deltaSwitches.length, 1);
    assert.equal(asHtmlElement(deltaSwitches[0], "delta toggle").disabled, true);
    assert.equal(findSwitchesBySuffix(appRoot, "-include-firmware-toggle").length, 0);

    renderInAct(
      root,
      <OtaDeltaOptions
        selectedCodename="cheetah"
        liveDevice={{ ...MATCHED_LIVE, installedIncremental: null, installedVersion: null }}
        matchedLive={{ ...MATCHED_LIVE, installedIncremental: null, installedVersion: null }}
        release={RELEASE}
        evaluation={{
          ...ELIGIBLE_EVAL,
          eligibleForDelta: false,
          hasFirmwareOta: false,
          isMajorUpgrade: true,
        }}
        preferDelta={false}
        includeFirmwareOta={false}
        disabled={false}
        onPreferDeltaChange={() => undefined}
        onIncludeFirmwareOtaChange={() => undefined}
      />,
    );
    assert.ok(appRoot.textContent.includes("Could not be read"));
    assert.equal(appRoot.textContent.includes("Connect in ADB mode to check"), false);
    assert.ok(
      appRoot.textContent.includes("Major version update to 2.9. Back up your data first."),
    );
    assert.equal(appRoot.textContent.includes("null"), false);
  });

  it("renders full-update fallback message when no delta package is available", () => {
    const { appRoot, root } = installTestDom();
    renderInAct(
      root,
      <OtaDeltaOptions
        selectedCodename="cheetah"
        liveDevice={null}
        matchedLive={null}
        release={RELEASE}
        evaluation={{
          ...ELIGIBLE_EVAL,
          deltaAvailable: false,
          eligibleForDelta: false,
          hasFirmwareOta: false,
        }}
        preferDelta={false}
        includeFirmwareOta={false}
        disabled={false}
        onPreferDeltaChange={() => undefined}
        onIncludeFirmwareOtaChange={() => undefined}
      />,
    );
    assert.ok(appRoot.textContent.includes("No delta update is available for this build."));
    assert.ok(appRoot.textContent.includes("The full update (2.00 GB) will be installed instead."));
  });
});
