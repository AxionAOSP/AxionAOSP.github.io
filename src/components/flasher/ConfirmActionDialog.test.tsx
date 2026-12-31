// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmActionDialog, type ConfirmActionDialogProps } from "./ConfirmActionDialog";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, pressKey, renderInAct, SVG_NAMESPACE,
  type TestDocument, type TestEventInit, type TestHtmlElement, type TestNode,
} from "./domTestHarness";

const noop = () => {};
const BASE_PROPS: ConfirmActionDialogProps = {
  open: true, title: "Confirm destructive flash action",
  summary: "Wipes userdata and flashes system partitions.",
  deviceName: "Pixel 9 Pro (caiman) with a very long variant label",
  confirmLabel: "Start flashing", onConfirm: noop, onCancel: noop,
};
function renderDialog(
  root: Root, overrides?: Partial<ConfirmActionDialogProps>, showTrigger = true
): ConfirmActionDialogProps {
  const props = { ...BASE_PROPS, ...overrides };
  const btn = showTrigger ? <button type="button" id="trigger-button">Open</button> : null;
  renderInAct(root, <>{btn}<ConfirmActionDialog {...props} /></>);
  return props;
}
function dialogParts(doc: TestDocument): [TestHtmlElement, TestHtmlElement, TestHtmlElement] {
  const dialog = asHtmlElement(doc.querySelector('[role="alertdialog"]'), "dialog");
  const btns = dialog.querySelectorAll("button");
  return [
    dialog,
    asHtmlElement(btns[0] ?? null, "Cancel"),
    asHtmlElement(btns[1] ?? null, "Confirm"),
  ];
}

describe("ConfirmActionDialog", () => {
  afterEach(cleanupActiveTestDom);

  it("renders nothing on SSR and stays idle when closed", () => {
    assert.equal(renderToStaticMarkup(<ConfirmActionDialog {...BASE_PROPS} open={false} />), "");
    assert.equal(renderToStaticMarkup(<ConfirmActionDialog {...BASE_PROPS} open />), "");
    const { document, appRoot, root } = installTestDom();
    document.body.style.overflow = "auto";
    renderDialog(root, { open: false });
    assert.equal(document.querySelector('[role="alertdialog"]'), null);
    assert.equal(document.body.style.overflow, "auto");
    assert.equal(appRoot.inert, false);
  });

  it("exposes alertdialog ARIA, theme tokens, overflow scroll, and truncation", () => {
    const { document, root } = installTestDom();
    const props = renderDialog(root);
    const [dialog] = dialogParts(document);
    const byId = (id: string) => document.querySelector(`[id="${id}"]`)?.textContent ?? "";
    const cls = (el: TestNode | null) => el?.getAttribute("class") ?? "";
    assert.equal(dialog.getAttribute("aria-modal"), "true");
    assert.equal(dialog.getAttribute("aria-hidden"), null);
    assert.equal(byId(dialog.getAttribute("aria-labelledby") ?? ""), props.title);
    const descIds = (dialog.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    assert.equal(descIds.length, 2);
    const desc = descIds.map(byId).join(" ");
    assert.equal(desc.includes("cannot be undone"), false);
    assert.ok(desc.includes("Device") && !desc.includes("Target device"));
    assert.ok(desc.includes(props.deviceName) && desc.includes(props.summary));
    assert.deepEqual([
      "max-h-[calc(100dvh-2rem)]", "overflow-y-auto",
      "bg-[var(--color-axion-bg)]", "border-[var(--color-axion-border)]",
    ].filter((t) => !cls(dialog).includes(t)), []);
    assert.ok(cls(document.querySelector("[data-lenis-prevent]")).includes("z-[60]"));
    const devCls = cls(dialog.querySelector(`[title="${props.deviceName}"]`));
    assert.ok(devCls.includes("min-w-0") && devCls.includes("truncate"));
    const lbl = dialog.querySelectorAll("span").find((s) => s.textContent === "Device");
    assert.ok(cls(lbl ?? null).includes("shrink-0"));
  });

  it("traps plain Tab, ignores modified Tab, and checks each dismiss path", () => {
    const { document, window, root } = installTestDom();
    let cancels = 0;
    let confirms = 0;
    renderDialog(root, {
      onCancel: () => void (cancels += 1), onConfirm: () => void (confirms += 1),
    });
    const [dialog, cancelBtn, confirmBtn] = dialogParts(document);
    const tab = (init?: TestEventInit) => pressKey(window, "Tab", init);
    assert.equal(document.activeElement, cancelBtn);
    const tabCases: ReadonlyArray<
      readonly [TestEventInit | undefined, boolean, TestHtmlElement, TestHtmlElement | null]
    > = [
      [{ shiftKey: true }, true, confirmBtn, null],
      [{ ctrlKey: true }, false, confirmBtn, null],
      [{ altKey: true }, false, confirmBtn, null],
      [{ metaKey: true }, false, confirmBtn, null],
      [undefined, true, cancelBtn, null],
      [undefined, false, cancelBtn, null],
      [undefined, true, cancelBtn, document.body],
      [{ shiftKey: true }, true, confirmBtn, dialog],
    ];
    for (const [init, prevented, expectedFocus, startFocus] of tabCases) {
      if (startFocus) {
        document.activeElement = startFocus;
      }
      assert.equal(tab(init).defaultPrevented, prevented);
      assert.equal(document.activeElement, expectedFocus);
    }
    const overlay = asHtmlElement(document.querySelector("[data-lenis-prevent]"), "overlay");
    const backdrop = asHtmlElement(overlay.querySelector('[aria-hidden="true"]'), "backdrop");
    const dismissChecks: ReadonlyArray<readonly [() => boolean | void, number, boolean?]> = [
      [() => dialog.click(), 0],
      [() => pressKey(window, "Escape").defaultPrevented, 1, true],
      [() => cancelBtn.click(), 2],
      [() => backdrop.click(), 3],
    ];
    for (const [run, expectedCancels, expectedReturn] of dismissChecks) {
      const result = run();
      if (expectedReturn !== undefined) {
        assert.equal(result, expectedReturn);
      }
      assert.equal(cancels, expectedCancels);
    }
    confirmBtn.click();
    assert.equal(confirms, 1);
  });

  it("locks scroll, toggles sibling inert, preserves focus, and restores state", () => {
    const { document, appRoot, root, window } = installTestDom();
    document.body.style.overflow = "scroll";
    const priorInert = document.body.appendChild(document.createElement("div"));
    priorInert.inert = true;
    renderDialog(root, { open: false });
    const trigger = asHtmlElement(document.querySelector('[id="trigger-button"]'), "trigger");
    trigger.focus();
    let first = 0;
    let second = 0;
    renderDialog(root, { onCancel: () => void (first += 1) });
    const portal = asHtmlElement(document.querySelector("[data-lenis-prevent]"), "portal");
    assert.equal(portal.inert, false);
    assert.equal(document.body.style.overflow, "hidden");
    assert.equal(appRoot.inert, true);
    assert.equal(priorInert.inert, true);
    const [, , confirmBtn] = dialogParts(document);
    confirmBtn.focus();
    renderDialog(root, { deviceName: "Pixel 9 (updated)", onCancel: () => void (second += 1) });
    assert.equal(document.activeElement, confirmBtn);
    pressKey(window, "Escape");
    assert.equal(first, 0);
    assert.equal(second, 1);
    renderDialog(root, { open: false });
    assert.equal(document.body.style.overflow, "scroll");
    assert.equal(appRoot.inert, false);
    assert.equal(priorInert.inert, true);
    assert.equal(document.activeElement, trigger);
  });

  it("guards detached or non-HTMLElement focus and cleans up on unmount", () => {
    const { document, appRoot, root, window } = installTestDom();
    renderDialog(root, { open: false }, true);
    const trigger = asHtmlElement(document.querySelector('[id="trigger-button"]'), "trigger");
    trigger.focus();
    let detachedFocusCalled = false;
    trigger.focus = () => void (detachedFocusCalled = true);
    renderDialog(root);
    renderDialog(root, undefined, false);
    renderDialog(root, { open: false }, false);
    assert.equal(detachedFocusCalled, false);
    const svgNode = appRoot.appendChild(document.createElementNS(SVG_NAMESPACE, "svg"));
    document.activeElement = svgNode;
    renderDialog(root, undefined, false);
    renderDialog(root, { open: false }, false);
    assert.notEqual(document.activeElement, svgNode);
    document.body.style.overflow = "auto";
    const sibling = document.body.appendChild(document.createElement("div"));
    const external = sibling.appendChild(document.createElement("button"));
    external.focus();
    let cancels = 0;
    renderDialog(root, { onCancel: () => void (cancels += 1) }, false);
    renderInAct(root, null);
    assert.equal(document.body.style.overflow, "auto");
    assert.equal(sibling.inert, false);
    assert.equal(appRoot.inert, false);
    assert.equal(document.activeElement, external);
    pressKey(window, "Escape");
    assert.equal(cancels, 0);
  });

  it("renders primary tone accent badge and pill while default stays destructive", () => {
    const { document, root } = installTestDom();
    const toneCases = [
      {
        props: undefined, btnHas: ["bg-red-700", "text-white"],
        btnLacks: "bg-[var(--color-flasher-primary)]",
        label: "default icon badge", badgeHas: ["bg-red-500/15", "text-red-300"],
      },
      {
        props: { tone: "primary" as const },
        btnHas: ["bg-[var(--color-flasher-primary)]", "text-[var(--color-flasher-on-primary)]"],
        btnLacks: "bg-red-700", label: "primary icon badge",
        badgeHas: ["bg-[var(--color-flasher-primary)]/15", "text-[var(--color-flasher-primary)]"],
      },
    ];
    for (const tc of toneCases) {
      renderDialog(root, tc.props);
      const [dialog, , confirm] = dialogParts(document);
      const btnCls = confirm.getAttribute("class") ?? "";
      assert.ok(tc.btnHas.every((cls) => btnCls.includes(cls)));
      assert.equal(btnCls.includes(tc.btnLacks), false);
      const badge = asHtmlElement(dialog.querySelector("svg")?.parentNode ?? null, tc.label);
      const badgeCls = badge.getAttribute("class") ?? "";
      assert.ok(tc.badgeHas.every((cls) => badgeCls.includes(cls)));
    }
  });
});
