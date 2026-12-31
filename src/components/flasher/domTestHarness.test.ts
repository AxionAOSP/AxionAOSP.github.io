// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act, createElement, useEffect } from "react";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, SVG_NAMESPACE, TestEvent,
  TestNode, TestSelectElement,
} from "./domTestHarness";

const PATCHED_KEYS = ["window", "document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;

function LifecycleCheck(props: { onUnmount: () => void }) {
  useEffect(() => props.onUnmount, [props.onUnmount]);
  return createElement("div", { id: "check" }, "ready");
}

describe("domTestHarness", () => {
  afterEach(cleanupActiveTestDom);

  it("restores globalThis own properties when createRoot throws during install", () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const marker = Symbol("existing-window");
    const hadWindow = Object.hasOwn(globals, "window");
    const originalWindow = globals.window;
    const originalAddListener = TestNode.prototype.addEventListener;
    globals.window = marker;
    TestNode.prototype.addEventListener = () => {
      throw new Error("mount failure");
    };
    try {
      assert.throws(() => installTestDom(), /mount failure/);
      assert.equal(globals.window, marker);
      assert.deepEqual(PATCHED_KEYS.slice(1).filter((key) => Object.hasOwn(globals, key)), []);
    } finally {
      TestNode.prototype.addEventListener = originalAddListener;
      if (hadWindow) {
        globals.window = originalWindow;
      } else {
        delete globals.window;
      }
    }
  });

  it("makes cleanup idempotent and tears down previous harness on consecutive installs", () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const unmounts: string[] = [];
    const track = (label: string) => () => {
      unmounts.push(label);
    };
    const first = installTestDom();
    renderInAct(first.root, createElement(LifecycleCheck, { onUnmount: track("first") }));
    const second = installTestDom();
    assert.deepEqual(unmounts, ["first"]);
    assert.deepEqual([globals.document, globals.window], [second.document, second.window]);
    first.cleanup();
    assert.deepEqual(unmounts, ["first"]);
    assert.equal(globals.document, second.document);
    renderInAct(second.root, createElement(LifecycleCheck, { onUnmount: track("second") }));
    second.cleanup();
    second.cleanup();
    cleanupActiveTestDom();
    assert.deepEqual(unmounts, ["first", "second"]);
    assert.deepEqual(PATCHED_KEYS.filter((key) => Object.hasOwn(globals, key)), []);
  });

  it("blurs focused elements when disabled or inert is set via setAttribute or React", () => {
    const { document, root } = installTestDom();
    let clicks = 0;
    const renderButton = (disabled: boolean) => {
      const props = {
        id: "action",
        disabled,
        onClick: () => {
          clicks += 1;
        },
      };
      renderInAct(root, createElement("button", props, "Flash"));
    };
    renderButton(false);
    const button = asHtmlElement(document.querySelector("#action"), "button");
    button.focus();
    assert.equal(document.activeElement, button);
    button.click();
    assert.equal(clicks, 1);
    renderButton(true);
    assert.equal(document.activeElement, document.body);
    button.focus();
    button.click();
    assert.equal(document.activeElement, document.body);
    assert.equal(clicks, 1);

    const container = document.body.appendChild(document.createElement("div"));
    const childButton = container.appendChild(document.createElement("button"));
    let childClicks = 0;
    childButton.addEventListener("click", () => {
      childClicks += 1;
    });
    childButton.focus();
    container.setAttribute("INERT", "");
    assert.equal(document.activeElement, document.body);
    childButton.focus();
    childButton.click();
    assert.equal(document.activeElement, document.body);
    assert.equal(childClicks, 0);
    container.removeAttribute("inert");
    container.setAttribute("disabled", "");
    childButton.click();
    assert.equal(childClicks, 0);
    const svg = document.createElementNS(SVG_NAMESPACE, "svg");
    assert.throws(() => asHtmlElement(svg, "svg"), /Expected svg to be HTMLElement/);
  });

  it("handles quoted commas, chained :not clauses, class tokens, and rejects bad selectors", () => {
    const { document, appRoot } = installTestDom();
    const add = (tag: string, attr?: [string, string]) => {
      const element = appRoot.appendChild(document.createElement(tag));
      if (attr) {
        element.setAttribute(attr[0], attr[1]);
      }
      return element;
    };
    const titled = add("span", ["title", "Pixel 9, Pro"]);
    const enabledInput = add("input", ["id", "enabled"]);
    add("input", ["disabled", ""]);
    add("input", ["hidden", ""]);
    add("div");
    const classed = add("div", ["class", "  primary   active  "]);
    const queryAll = (selector: string) => document.querySelectorAll(selector);

    assert.equal(document.querySelector('[title="Pixel 9, Pro"]'), titled);
    assert.equal(document.querySelector("[title='Pixel 9, Pro']"), titled);
    assert.deepEqual(queryAll('[title="Pixel 9, Pro"], #enabled'), [titled, enabledInput]);
    assert.deepEqual(queryAll("input:not([disabled]):not([hidden])"), [enabledInput]);
    assert.deepEqual(queryAll(".primary.active"), [classed]);

    const emptyLeaf = document.createElement("div");
    const invalidSelectors = [
      "", "   ", "button,", ",button", ".", "#", "button.",
      "form .error", '[role="dialog"] button', "form > button",
      "[disabled", "[]", '[title="unclosed]', '[title^="Pixel"]',
      "button:not([disabled]", "button:not()", "button:not(:not([disabled]))", "button:hover",
    ];
    for (const selector of invalidSelectors) {
      assert.throws(() => document.querySelector(selector), /Unsupported selector/, selector);
      assert.throws(() => emptyLeaf.querySelector(selector), /Unsupported selector/, selector);
    }
  });

  it("supports controlled select options, value updates, and single-select exclusion", () => {
    const { document, root } = installTestDom();
    const seen: string[] = [];
    const renderSelect = (value: string) => {
      renderInAct(
        root,
        createElement(
          "select",
          {
            id: "slot",
            value,
            onChange: (event: { target: { value: string } }) => {
              seen.push(event.target.value);
            },
          },
          createElement("option", { value: "auto" }, "Auto"),
          createElement("option", { value: "a" }, "Slot A"),
          createElement("option", { value: "b" }, "Slot B"),
        ),
      );
    };
    renderSelect("auto");
    const select = document.querySelector("#slot");
    assert.ok(select instanceof TestSelectElement);
    assert.deepEqual([select.options.length, select.value], [3, "auto"]);
    select.value = "b";
    act(() => {
      select.dispatchEvent(new TestEvent("change"));
    });
    renderSelect("b");
    assert.deepEqual([select.value, select.options.map((opt) => opt.selected), seen], [
      "b", [false, false, true], ["b"],
    ]);
    const option = select.options[0];
    option.value = "slot-x";
    assert.equal(option.value, "slot-x");
    assert.equal(select.querySelector('option[value="slot-x"]'), option);
    option.setAttribute("value", "slot-y");
    assert.equal(option.value, "slot-y");
    option.removeAttribute("value");
    assert.equal(option.value, "Auto");
  });

  it("updates text node values, clears currentTarget after dispatch, and preserves self-insert", () => {
    const { document, appRoot } = installTestDom();
    const text = document.createTextNode("initial");
    text.textContent = "updated";
    assert.deepEqual([text.nodeValue, text.textContent, text.childNodes.length], [
      "updated", "updated", 0,
    ]);

    const first = appRoot.appendChild(document.createElement("button"));
    const second = appRoot.appendChild(document.createElement("span"));
    first.focus();
    assert.equal(appRoot.insertBefore(first, first), first);
    assert.deepEqual(appRoot.childNodes, [first, second]);
    assert.equal(document.activeElement, first);

    const normalEvent = new TestEvent("ping");
    first.dispatchEvent(normalEvent);
    assert.equal(normalEvent.currentTarget, null);
    first.addEventListener("boom", () => {
      throw new Error("handler failure");
    });
    const failingEvent = new TestEvent("boom");
    assert.throws(() => first.dispatchEvent(failingEvent), /handler failure/);
    assert.equal(failingEvent.currentTarget, null);
  });
});
