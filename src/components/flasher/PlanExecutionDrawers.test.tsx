// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import type { LogEntry } from "@/lib/flasher/types";
import { CliCommandsDrawer, OperationLogConsole } from "./PlanExecutionDrawers";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct,
  type TestHtmlElement, type TestNode,
} from "./domTestHarness";

const LOGS: LogEntry[] = [
  { id: 1, timestamp: "12:00:00", level: "info", message: "Connected" },
  { id: 2, timestamp: "12:00:01", level: "warn", message: "Retry" },
  { id: 3, timestamp: "12:00:02", level: "success", message: "Verified" },
];
const COMMANDS = ["fastboot flash boot boot.img", "adb sideload ota.zip"];
const ERROR_LOG: LogEntry = {
  id: 4,
  timestamp: "12:00:03",
  level: "error",
  message: "USB dropped",
};

function findButton(container: TestNode, text: string): TestHtmlElement {
  const match = container.querySelectorAll("button").find((el) => el.textContent.includes(text));
  return asHtmlElement(match ?? null, `button "${text}"`);
}

function setNavigatorProp(key: "clipboard", value: unknown): () => void {
  const prev = Object.getOwnPropertyDescriptor(navigator, key);
  Object.defineProperty(navigator, key, { configurable: true, writable: true, value });
  return () => {
    if (prev) {
      Object.defineProperty(navigator, key, prev);
    } else {
      Reflect.deleteProperty(navigator, key);
    }
  };
}

function stubClipboard(writeText: (text: string) => Promise<void>): () => void {
  return setNavigatorProp("clipboard", { writeText });
}

function useFakeTimers(): { fireAll: () => void; restore: () => void } {
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  const pending = new Map<number, () => void>();
  let nextId = 1;
  globalThis.setTimeout = ((fn: () => void) => {
    const id = nextId++;
    pending.set(id, fn);
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    pending.delete(id as unknown as number);
  }) as unknown as typeof clearTimeout;
  return {
    fireAll: () => {
      const callbacks = Array.from(pending.values());
      pending.clear();
      act(() => {
        for (const callback of callbacks) {
          callback();
        }
      });
    },
    restore: () => {
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("PlanExecutionDrawers", () => {
  afterEach(cleanupActiveTestDom);

  it("renders manual commands drawer with spaced count pill and clipboard feedback", async () => {
    const { appRoot, root } = installTestDom();
    const copied: string[] = [];
    const restoreClip = stubClipboard(async (text) => {
      copied.push(text);
    });
    const timers = useFakeTimers();
    try {
      renderInAct(root, <CliCommandsDrawer commands={[]} />);
      assert.equal(appRoot.textContent.trim(), "");
      renderInAct(root, <CliCommandsDrawer commands={COMMANDS} />);
      const toggle = findButton(appRoot, "Manual commands");
      assert.equal(toggle.textContent.trim(), "Manual commands 2");
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.ok((toggle.getAttribute("class") ?? "").includes("motion-reduce:transition-none"));
      renderInAct(root, null);
      renderInAct(root, <CliCommandsDrawer commands={COMMANDS} />);
      findButton(appRoot, "Manual commands").click();
      assert.equal(findButton(appRoot, "Manual commands").getAttribute("aria-expanded"), "true");
      assert.ok(appRoot.querySelector("pre")?.textContent.includes(COMMANDS[0]));
      findButton(appRoot, "Copy").click();
      await flushMicrotasks();
      assert.deepEqual(copied, [COMMANDS.join("\n")]);
      assert.equal(
        findButton(appRoot, "Copied").getAttribute("aria-label"),
        "Copied manual commands",
      );
      timers.fireAll();
      assert.equal(findButton(appRoot, "Copy").getAttribute("aria-label"), "Copy manual commands");
    } finally {
      timers.restore();
      restoreClip();
    }
  });

  it("handles missing or rejected clipboard without claiming copied", async () => {
    const { appRoot, root } = installTestDom();
    const restoreMissing = setNavigatorProp("clipboard", undefined);
    try {
      renderInAct(root, <CliCommandsDrawer commands={["fastboot devices"]} />);
      findButton(appRoot, "Manual commands").click();
      findButton(appRoot, "Copy").click();
      await flushMicrotasks();
      assert.equal(findButton(appRoot, "Copy").getAttribute("aria-label"), "Copy manual commands");
    } finally {
      restoreMissing();
    }
    const restoreReject = stubClipboard(async () => {
      throw new Error("denied");
    });
    try {
      findButton(appRoot, "Copy").click();
      await flushMicrotasks();
      assert.equal(findButton(appRoot, "Copy").getAttribute("aria-label"), "Copy manual commands");
    } finally {
      restoreReject();
    }
  });

  it("auto-opens on errors, shows red pill when collapsed, and clears logs", async () => {
    const { appRoot, root } = installTestDom();
    const copied: string[] = [];
    let clears = 0;
    const restoreClip = stubClipboard(async (text) => {
      copied.push(text);
    });
    try {
      const draw = (entries: LogEntry[]) => renderInAct(
        root,
        <OperationLogConsole logs={entries} onClearLogs={() => { clears += 1; }} />
      );
      draw(LOGS);
      const toggle = findButton(appRoot, "Logs");
      assert.equal(toggle.textContent.trim(), "Logs 3");
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(appRoot.querySelector('[role="log"]'), null);
      draw([...LOGS, ERROR_LOG]);
      assert.equal(findButton(appRoot, "Logs").getAttribute("aria-expanded"), "true");
      assert.equal(findButton(appRoot, "Logs").textContent.trim(), "Logs 4");
      const logBox = asHtmlElement(appRoot.querySelector('[role="log"]'), "log");
      assert.ok(logBox.textContent.includes("USB dropped"));
      findButton(appRoot, "Copy").click();
      await flushMicrotasks();
      assert.ok(copied[0]?.includes("[ERROR] USB dropped"));
      findButton(appRoot, "Logs").click();
      assert.equal(findButton(appRoot, "Logs").getAttribute("aria-expanded"), "false");
      const errorPill = findButton(appRoot, "Logs")
        .querySelectorAll("span")
        .find((el) => (el.getAttribute("class") ?? "").includes("bg-red-500/15"));
      const pillCls = errorPill?.getAttribute("class") ?? "";
      assert.equal(pillCls.includes("bg-red-500/15"), true);
      assert.equal(pillCls.includes("text-red-300"), true);
      assert.equal(pillCls.includes("#"), false);
      assert.ok(errorPill?.querySelector("svg") !== null);
      assert.ok((errorPill?.textContent ?? "").includes("Error:"));
      assert.ok((errorPill?.textContent ?? "").includes("4"));
      findButton(appRoot, "Logs").click();
      findButton(appRoot, "Clear").click();
      assert.equal(clears, 1);
      draw([]);
      assert.ok(appRoot.textContent.includes("No logs yet."));
    } finally {
      restoreClip();
    }
  });
});
