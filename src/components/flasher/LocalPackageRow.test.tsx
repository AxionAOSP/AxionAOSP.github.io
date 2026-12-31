// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  LocalPackageSelection,
  PackageArtifactType,
  ZipOtaMetadata,
} from "@/lib/flasher/types";
import LocalPackageRowDefault, {
  PACKAGE_TYPE_LABELS, LocalPackageRow, type LocalPackageRowProps,
} from "./LocalPackageRow";
import {
  asHtmlElement,
  cleanupActiveTestDom,
  installTestDom,
  renderInAct,
  TestEvent,
  type TestHtmlElement,
} from "./domTestHarness";

const noop = () => undefined;

function makeFile(name: string, size: number): File {
  if (!Number.isFinite(size) || size < 0) {
    const file = new File([], name);
    Object.defineProperty(file, "size", { value: size });
    return file;
  }
  const bytes = size > 0 ? [new Uint8Array(size)] : [];
  return new File(bytes, name);
}

function makeMetadata(overrides: Partial<ZipOtaMetadata> = {}): ZipOtaMetadata {
  return {
    preDevice: [],
    preBuildIncremental: null,
    postBuildIncremental: null,
    postTimestamp: null,
    otaType: null,
    hasPayloadBin: false,
    payloadProperties: [],
    hasFastbootInfo: false,
    fastbootInfoCommands: [],
    androidInfoRequirements: {},
    imageEntries: [],
    ...overrides,
  };
}

function makeSelection(
  name: string,
  size: number,
  type: PackageArtifactType,
  extra: Partial<Omit<LocalPackageSelection, "file" | "type">> = {},
): LocalPackageSelection {
  return { file: makeFile(name, size), type, ...extra };
}

type RowOverrides = Partial<LocalPackageRowProps> & { item: LocalPackageSelection };

function mountRow(root: Root, overrides: RowOverrides): void {
  renderInAct(
    root,
    <LocalPackageRow
      item={overrides.item}
      disabled={overrides.disabled ?? false}
      onPartitionChange={overrides.onPartitionChange ?? noop}
      onRemove={overrides.onRemove ?? noop}
    />,
  );
}

function editInputValue(input: TestHtmlElement, nextValue: string): void {
  Object.assign(input, { attachEvent: noop, detachEvent: noop, type: "text" });
  act(() => {
    input.dispatchEvent(new TestEvent("focusin"));
  });
  Object.assign(input, { value: nextValue });
  act(() => {
    input.dispatchEvent(new TestEvent("keyup"));
  });
  act(() => {
    input.dispatchEvent(new TestEvent("focusout"));
  });
}

describe("LocalPackageRow", () => {
  afterEach(cleanupActiveTestDom);

  it("renders OTA metadata fields and handles unavailable file sizes", () => {
    assert.equal(LocalPackageRow, LocalPackageRowDefault);
    assert.equal(PACKAGE_TYPE_LABELS["full-ota"], "Full OTA");
    const dom = installTestDom();
    const otaMeta = makeMetadata({
      preDevice: ["cheetah", "panther"],
      otaType: "AB",
      hasPayloadBin: true,
      preBuildIncremental: "eng.20260301",
      postBuildIncremental: "eng.20260401",
    });
    mountRow(dom.root, {
      item: makeSelection("axion-cheetah.zip", 2 * 1024 * 1024, "full-ota", {
        metadata: otaMeta,
      }),
    });
    const text = dom.appRoot.textContent;
    const nameEl = asHtmlElement(dom.appRoot.querySelector("p"), "filename");
    const nameCls = nameEl.getAttribute("class") ?? "";
    assert.ok(nameCls.includes("wrap-anywhere"));
    assert.equal(nameCls.includes("break-words") || nameCls.includes("break-all"), false);
    assert.ok(text.includes("axion-cheetah.zip") && text.includes("Full OTA"));
    assert.ok(text.includes("2.0 MB") && text.includes("Device") && text.includes("Type"));
    assert.ok(text.includes("From build") && text.includes("To build"));
    assert.equal(text.includes("pre-device"), false);
    assert.ok(text.includes("cheetah, panther") && text.includes("AB · payload.bin present"));
    assert.ok(text.includes("eng.20260301") && text.includes("eng.20260401"));
    assert.equal(dom.appRoot.querySelector("input"), null);

    mountRow(dom.root, {
      item: makeSelection("unknown.zip", Number.NaN, "unknown", { metadata: makeMetadata() }),
    });
    const fallbackText = dom.appRoot.textContent;
    assert.ok(fallbackText.includes("Package"));
    assert.ok(fallbackText.includes("Size unavailable"));
    assert.ok(fallbackText.includes("Any"));
    assert.ok(fallbackText.includes("Unknown · no payload.bin"));
  });

  it("renders fastboot-info commands and requirements when hasFastbootInfo is true", () => {
    const dom = installTestDom();
    const metadata = makeMetadata({
      hasFastbootInfo: true,
      fastbootInfoCommands: ["flash boot", "reboot fastboot"],
      androidInfoRequirements: { product: ["cheetah"] },
      imageEntries: ["boot.img"],
    });
    mountRow(dom.root, {
      item: makeSelection("cheetah-img.zip", 512 * 1024, "unknown", { metadata }),
    });
    const text = dom.appRoot.textContent;
    assert.ok(text.includes("fastboot-info.txt"));
    assert.ok(text.includes("2 tasks"));
    assert.ok(text.includes("product=cheetah"));
    assert.ok(text.includes("Images (1): boot.img"));
    assert.equal(text.includes("From build"), false);
    const commandBlock = asHtmlElement(dom.appRoot.querySelector("pre"), "command block");
    const commandCls = commandBlock.getAttribute("class") ?? "";
    assert.ok(commandCls.includes("wrap-anywhere") && !commandCls.includes("break-words"));
    assert.equal(commandBlock.textContent, "flash boot\nreboot fastboot");
  });

  it("renders legacy fastboot metadata without fastboot-info.txt", () => {
    const dom = installTestDom();
    const metadata = makeMetadata({
      hasFastbootInfo: false,
      androidInfoRequirements: { product: ["panther", "cheetah"] },
      imageEntries: ["boot.img", "system.img"],
    });
    mountRow(dom.root, {
      item: makeSelection("panther-img.zip", 256 * 1024, "fastboot-updatepackage", {
        metadata,
      }),
    });
    const text = dom.appRoot.textContent;
    assert.ok(text.includes("Fastboot Package"));
    assert.ok(text.includes("256.0 KB"));
    assert.ok(text.includes("android-info.txt"));
    assert.ok(text.includes("2 images"));
    assert.ok(text.includes("product=panther|cheetah"));
    assert.ok(text.includes("Images (2): boot.img, system.img"));
    assert.equal(dom.appRoot.querySelector("pre"), null);
  });

  it("binds partition label, emits callbacks, and enforces disabled guard", () => {
    const dom = installTestDom();
    const edits: Array<{
      filename: string;
      value: string;
    }> = [];
    const removals: string[] = [];
    const item = makeSelection("boot.img", 0, "partition-image", { partitionName: "boot" });
    const onPartitionChange = (filename: string, value: string) => {
      edits.push({ filename, value });
    };
    const onRemove = (filename: string) => {
      removals.push(filename);
    };

    mountRow(dom.root, { item, disabled: false, onPartitionChange, onRemove });
    assert.ok(dom.appRoot.textContent.includes("Partition Image"));
    assert.ok(dom.appRoot.textContent.includes("Size unavailable"));
    const label = asHtmlElement(dom.appRoot.querySelector("label"), "partition label");
    const inputId = label.getAttribute("for");
    assert.equal(label.textContent, "Partition");
    assert.ok(Boolean(inputId));
    const input = asHtmlElement(dom.appRoot.querySelector(`[id="${inputId}"]`), "partition input");
    assert.equal(Reflect.get(input, "value"), "boot");
    editInputValue(input, "vendor_boot");
    assert.deepEqual(edits, [{ filename: "boot.img", value: "vendor_boot" }]);

    const removeButton = asHtmlElement(
      dom.appRoot.querySelector('button[aria-label="Remove boot.img"]'),
      "remove button",
    );
    assert.equal(removeButton.getAttribute("type"), "button");
    removeButton.click();
    assert.deepEqual(removals, ["boot.img"]);

    mountRow(dom.root, { item, disabled: true, onPartitionChange, onRemove });
    assert.equal(input.disabled, true);
    assert.equal(removeButton.disabled, true);
    editInputValue(input, "recovery");
    removeButton.click();
    assert.equal(edits.length, 1);
    assert.equal(removals.length, 1);
  });
});
