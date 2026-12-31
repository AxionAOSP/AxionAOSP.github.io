// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act, type SetStateAction } from "react";
import type { Root } from "react-dom/client";
import type { LocalPackageSelection } from "@/lib/flasher/types";
import { LocalPackageMode } from "./LocalPackageMode";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestEvent, TestNode,
} from "./domTestHarness";
import { makeBinaryFile, makeZipFile } from "./zipFixtureTestHelper";

const noop = () => undefined;
const makePkg = (name: string, size: number): LocalPackageSelection =>
  ({ file: makeBinaryFile(name, size), type: "partition-image" });
const findButton = (root: TestNode, text: string) => asHtmlElement(
  root.querySelectorAll("button").find((el) => el.textContent.includes(text)) ?? null, text,
);
const findFileInput = (root: TestNode) =>
  asHtmlElement(root.querySelector('input[accept=".zip,.img"]'), "file input");

function mountHarness(root: Root, initial: LocalPackageSelection[] = [], disabled = false) {
  let packages = initial;
  let updates = 0;
  let locked = disabled;
  const onSet = (next: SetStateAction<LocalPackageSelection[]>) => {
    updates += 1;
    packages = typeof next === "function" ? next(packages) : next;
    render();
  };
  const render = () => renderInAct(
    root,
    <LocalPackageMode localPackages={packages} disabled={locked} onLocalPackagesChange={onSet} />,
  );
  render();
  return {
    getPackages: () => packages, getUpdates: () => updates,
    setDisabled: (next: boolean) => {
      locked = next;
      render();
    },
    setPackages: (next: LocalPackageSelection[]) => {
      packages = next;
      render();
    },
  };
}

async function flushMicrotasks(before?: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    if (before) await before();
    for (let step = 0; step < 32; step += 1) {
      await Promise.resolve();
    }
  });
}

function fireEvent<T extends Record<string, unknown>>(target: TestNode, type: string, extra?: T) {
  const event = Object.assign(new TestEvent(type), extra) as TestEvent & T;
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function dropFiles(root: TestNode, files: File[]) {
  const zone = asHtmlElement(findFileInput(root).parentNode, "dropzone");
  fireEvent(zone, "drop", { dataTransfer: { files } });
  return flushMicrotasks();
}

function createDeferred() {
  let resolve: () => void = noop;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function guardFileSlices(file: File, onRead?: (start?: number, end?: number) => void) {
  const { promise: guard, resolve: release } = createDeferred();
  const baseSlice = file.slice.bind(file);
  file.slice = (start?: number, end?: number, type?: string) => {
    const chunk = baseSlice(start, end, type);
    chunk.arrayBuffer = async () => {
      await guard;
      const buf = await Blob.prototype.arrayBuffer.call(chunk);
      onRead?.(start, end);
      return buf;
    };
    return chunk;
  };
  return release;
}

async function startDeferredRun(name: string, initial: LocalPackageSelection[] = []) {
  const entryPath = "META-INF/com/android/metadata";
  const body = "ota-type=AB\n";
  const dataStart = 30 + entryPath.length;
  const { promise: done, resolve: finish } = createDeferred();
  const file = makeZipFile(name, [[entryPath, body]]);
  const release = guardFileSlices(file, (s, e) => {
    if (s === dataStart && e === dataStart + body.length) finish();
  });
  const dom = installTestDom();
  const harness = mountHarness(dom.root, initial);
  await dropFiles(dom.appRoot, [file]);
  return {
    dom, harness,
    finish: () => flushMicrotasks(() => {
      release();
      return done;
    }),
  };
}

describe("LocalPackageMode", () => {
  afterEach(cleanupActiveTestDom);

  it("renders empty dropzone, enforces hidden input a11y, and forwards picker clicks", () => {
    const { appRoot, root } = installTestDom();
    const { setDisabled } = mountHarness(root);
    assert.ok(appRoot.textContent.includes("Drop .zip or .img files here"));
    assert.ok(!appRoot.textContent.includes("Selected files"));
    assert.equal(appRoot.querySelector('[role="alert"], [role="status"]'), null);
    const input = findFileInput(appRoot);
    assert.equal(input.getAttribute("tabindex"), "-1");
    assert.equal(input.getAttribute("aria-hidden"), "true");
    let clicks = 0;
    input.addEventListener("click", () => {
      clicks += 1;
    });
    const choose = findButton(appRoot, "Choose files");
    choose.click();
    assert.equal(clicks, 1);
    setDisabled(true);
    choose.click();
    assert.equal(choose.disabled, true);
    assert.equal(clicks, 1);
  });

  it("tracks drag containment and dropEffect across enabled and disabled states", () => {
    const { appRoot, root } = installTestDom();
    const { setDisabled } = mountHarness(root);
    const zone = asHtmlElement(findFileInput(appRoot).parentNode, "dropzone");
    Object.assign(zone, { contains: (target: TestNode) => target.ancestors().includes(zone) });
    const prevNode = Reflect.get(globalThis, "Node");
    Reflect.set(globalThis, "Node", TestNode);
    try {
      const idleClass = zone.getAttribute("class");
      const over = fireEvent(zone, "dragover", { dataTransfer: { dropEffect: "" } });
      assert.equal(over.defaultPrevented, true);
      assert.equal(over.dataTransfer.dropEffect, "copy");
      assert.notEqual(zone.getAttribute("class"), idleClass);
      fireEvent(zone, "dragleave", { relatedTarget: zone.querySelector("h3") });
      assert.notEqual(zone.getAttribute("class"), idleClass);
      fireEvent(zone, "dragleave", { relatedTarget: appRoot });
      assert.equal(zone.getAttribute("class"), idleClass);
      setDisabled(true);
      const lockedOver = fireEvent(zone, "dragover", { dataTransfer: { dropEffect: "" } });
      assert.equal(lockedOver.dataTransfer.dropEffect, "none");
      assert.equal(zone.getAttribute("class"), idleClass);
    } finally {
      Reflect.set(globalThis, "Node", prevNode);
    }
  });

  it("ingests file input, deduplicates drops, and renders staged rows", async () => {
    const { appRoot, root } = installTestDom();
    const { getPackages } = mountHarness(root);
    const input = findFileInput(appRoot);
    Object.assign(input, { files: [makeBinaryFile("boot.img", 4096)], value: "x" });
    fireEvent(input, "change");
    await flushMicrotasks();
    assert.equal(Reflect.get(input, "value"), "");
    assert.equal(getPackages().length, 1);
    assert.ok(appRoot.textContent.includes("Selected files (1)"));
    await dropFiles(appRoot, [makeBinaryFile("BOOT.IMG", 8192)]);
    assert.equal(getPackages().length, 1);
    assert.equal(getPackages()[0]?.file.name, "BOOT.IMG");
    assert.equal(getPackages()[0]?.file.size, 8192);
  });

  it("edits partition names, removes rows, and clears staged packages", async () => {
    const { appRoot, root } = installTestDom();
    const { getPackages } = mountHarness(root);
    await dropFiles(appRoot, [makeBinaryFile("-w.img"), makeBinaryFile("dtbo.img")]);
    const id = asHtmlElement(appRoot.querySelector("label"), "label").getAttribute("for");
    const input = asHtmlElement(appRoot.querySelector(`[id="${id}"]`), "partition input");
    Object.assign(input, { attachEvent: noop, detachEvent: noop, type: "text" });
    fireEvent(input, "focusin");
    Object.assign(input, { value: "vendor_boot!! " });
    fireEvent(input, "keyup");
    fireEvent(input, "focusout");
    assert.equal(getPackages()[0]?.partitionName, "vendor_boot");
    asHtmlElement(appRoot.querySelector('button[aria-label="Remove -w.img"]'), "remove").click();
    assert.equal(getPackages().length, 1);
    findButton(appRoot, "Clear all").click();
    assert.equal(getPackages().length, 0);
    const locked = mountHarness(root, [makePkg("boot.img", 2048)], true);
    findButton(appRoot, "Clear all").click();
    assert.equal(locked.getUpdates(), 0);
  });

  it("rejects invalid files and clears mixed-drop errors on external updates", async () => {
    const { appRoot, root } = installTestDom();
    const { getPackages, setPackages } = mountHarness(root);
    const alertText = () => appRoot.querySelector('[role="alert"]')?.textContent ?? "";
    await dropFiles(appRoot, [new File(["hello"], "notes.txt")]);
    assert.ok(alertText().includes("Only .zip packages and .img partition images"));
    await dropFiles(appRoot, [makeBinaryFile("boot.img", 4096), new File(["bad"], "broken.zip")]);
    assert.ok(alertText().includes("broken.zip:"));
    await dropFiles(appRoot, [makeBinaryFile("boot.img", 4096), new File(["bad"], "broken2.zip")]);
    assert.equal(getPackages().length, 1);
    assert.ok(alertText().includes("broken2.zip:"));
    setPackages([...getPackages(), makePkg("dtbo.img", 1024)]);
    assert.equal(appRoot.querySelector('[role="alert"]'), null);
  });

  it("cancels in-flight inspection on unmount, clear all, and disabled toggle", async () => {
    const run1 = await startDeferredRun("slow-unmount.zip");
    const statusText = run1.dom.appRoot.querySelector('[role="status"]')?.textContent ?? "";
    assert.ok(statusText.includes("Reading file details..."));
    assert.equal(findButton(run1.dom.appRoot, "Reading file...").disabled, true);
    assert.equal(findFileInput(run1.dom.appRoot).disabled, true);
    run1.dom.cleanup();
    await run1.finish();
    assert.equal(run1.harness.getUpdates(), 0);
    const clearRun = await startDeferredRun("slow-clear.zip", [makePkg("boot.img", 1024)]);
    findButton(clearRun.dom.appRoot, "Clear all").click();
    await clearRun.finish();
    assert.deepEqual(clearRun.harness.getPackages(), []);
    const disableRun = await startDeferredRun("slow-disable.zip");
    disableRun.harness.setDisabled(true);
    assert.equal(disableRun.dom.appRoot.querySelector('[role="status"]'), null);
    await disableRun.finish();
    assert.equal(disableRun.harness.getUpdates(), 0);
  });

  it("locks drag-and-drop during inspection and completes after re-enabling", async () => {
    const run = await startDeferredRun("slow-lock.zip");
    const zone = asHtmlElement(findFileInput(run.dom.appRoot).parentNode, "dropzone");
    const over = fireEvent(zone, "dragover", { dataTransfer: { dropEffect: "" } });
    assert.equal(over.dataTransfer.dropEffect, "none");
    await dropFiles(run.dom.appRoot, [makeBinaryFile("boot.img", 2048)]);
    assert.equal(run.harness.getUpdates(), 0);
    await run.finish();
    assert.deepEqual(run.harness.getPackages().map((p) => p.file.name), ["slow-lock.zip"]);
    run.harness.setDisabled(true);
    run.harness.setDisabled(false);
    const okZip = makeZipFile("ok.zip", [["META-INF/com/android/metadata", "ota-type=AB\n"]]);
    await dropFiles(run.dom.appRoot, [okZip]);
    assert.equal(run.harness.getPackages().length, 2);
  });

  it("preserves mixed-drop error when another staged item is removed mid-inspection", async () => {
    const broken = makeBinaryFile("broken.zip", 64);
    const release = guardFileSlices(broken);
    const { appRoot, root } = installTestDom();
    const h = mountHarness(root, [makePkg("a.img", 1024)]);
    await dropFiles(appRoot, [makeBinaryFile("boot.img", 2048), broken]);
    asHtmlElement(appRoot.querySelector('button[aria-label="Remove a.img"]'), "remove").click();
    await flushMicrotasks(release);
    assert.deepEqual(h.getPackages().map((p) => p.file.name), ["boot.img"]);
    assert.ok((appRoot.querySelector('[role="alert"]')?.textContent ?? "").includes("broken.zip:"));
    h.setPackages([makePkg("dtbo.img", 1024)]);
    assert.equal(appRoot.querySelector('[role="alert"]'), null);
  });
});
