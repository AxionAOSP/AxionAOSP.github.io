// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type {
  FlashStep, PreFlightIssue, PreFlightRecoveryAction, TransferProgress,
} from "@/lib/flasher/types";
import {
  DeltaFallbackBanner, PreFlightIssueRow, TransferProgressBlock, WaitingCheckpointBanner,
} from "./PlanExecutionDetails";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct,
  type TestHtmlElement, type TestNode,
} from "./domTestHarness";

const STEP: FlashStep = { id: "s", type: "adb-sideload", title: "Axion", detail: "Apply." };

function makeIssue(
  id: string, severity: PreFlightIssue["severity"], recoveryAction?: PreFlightRecoveryAction
): PreFlightIssue {
  return { id, severity, title: id, detail: `Detail for ${id}.`, recoveryAction };
}

type ProgressOptions = {
  percent: number;
  bps: number;
  xfer?: number;
  done?: number;
  total?: number;
  phase?: string;
};

function makeProgress({
  percent, bps, xfer, done = 0, total = 0, phase = "Sideloading package",
}: ProgressOptions): TransferProgress {
  return {
    phase,
    transferredBytes: done,
    totalBytes: total,
    percent,
    bytesPerSecond: bps,
    xferMultiplier: xfer,
  };
}

function findButton(container: TestNode, text: string): TestHtmlElement {
  const match = container.querySelectorAll("button").find((el) => el.textContent.includes(text));
  return asHtmlElement(match ?? null, `button "${text}"`);
}

function assertAttrs(node: TestNode, names: string[], expected: Array<string | null>): void {
  assert.deepEqual(names.map((name) => node.getAttribute(name)), expected);
}

describe("PlanExecutionDetails", () => {
  afterEach(cleanupActiveTestDom);

  it("renders issue rows, checkpoint, and delta fallback actions", () => {
    const { appRoot, root } = installTestDom();
    const actions: PreFlightRecoveryAction[] = [];
    const counts = [0, 0, 0];
    const issues = [
      makeIssue("Snap", "blocker", "cancel-snapshot"),
      makeIssue("ADB", "warning", "reboot-bootloader"),
      makeIssue("Slot A", "info"),
    ];
    const draw = (usb: boolean, running: boolean) => renderInAct(root, <>
      <ul>
        {issues.map((issue, idx) => (
          <PreFlightIssueRow
            key={issue.id}
            issue={issue}
            isRunning={idx === 1}
            hasConnectedDevice
            onApplyRecoveryAction={(a) => void actions.push(a)}
          />
        ))}
      </ul>
      <WaitingCheckpointBanner
        waitingPrompt={{ step: STEP, prompt: "Apply via ADB." }}
        webUsbSupported={usb}
        onContinueCheckpoint={() => void (counts[0] += 1)}
        onConnectUsb={() => void (counts[1] += 1)}
      />
      <DeltaFallbackBanner
        offer={{ step: STEP, reason: "Mismatch." }}
        isRunning={running}
        hasConnectedDevice
        onAcceptDeltaFallback={() => void (counts[2] += 1)}
      />
    </>);
    draw(true, false);
    const rows = appRoot.querySelectorAll("li");
    assert.equal(rows.length, 3);
    assert.ok(rows[0].querySelector('[role="alert"]') && rows[2].querySelector("button") === null);
    const recoveryCls = findButton(rows[0], "Cancel pending update").getAttribute("class") ?? "";
    assert.ok(recoveryCls.includes("enabled:hover:bg-white/[0.18]"));
    assert.ok(recoveryCls.includes("motion-reduce:transition-none"));
    const status = asHtmlElement(appRoot.querySelector('[role="status"]'), "status");
    const statusPromptCls = status.querySelector("p")?.getAttribute("class") ?? "";
    assert.equal(statusPromptCls.includes("text-white/80"), false);
    assert.equal(statusPromptCls.includes("text-white/85"), true);
    assert.ok((findButton(status, "Continue").getAttribute("class") ?? "").includes("rounded-full"));
    assert.ok(
      (findButton(status, "Check device").getAttribute("class") ?? "").includes("rounded-full")
    );
    const delta = asHtmlElement(
      appRoot.querySelectorAll('[role="alert"]')
        .find((el) => el.textContent.includes("Delta update failed: Axion")) ?? null,
      "delta"
    );
    for (const lbl of [
      "Cancel pending update", "Reboot to bootloader", "Continue", "Check device",
      "Use full update",
    ]) {
      findButton(appRoot, lbl).click();
    }
    draw(false, true);
    const fallbackBtn = findButton(delta, "Use full update");
    fallbackBtn.click();
    assert.deepEqual([actions, counts], [["cancel-snapshot"], [1, 1, 1]]);
    assert.ok(
      status.getAttribute("aria-live") === "polite"
      && fallbackBtn.disabled
      && status.querySelectorAll("button").length === 1
    );
  });

  it("disables issue recovery and delta fallback actions when disconnected", () => {
    const { appRoot, root } = installTestDom();
    let calls = 0;
    const draw = (connected: boolean) => renderInAct(root, <>
      <ul>
        <PreFlightIssueRow
          issue={makeIssue("Snap", "blocker", "cancel-snapshot")}
          isRunning={false}
          hasConnectedDevice={connected}
          onApplyRecoveryAction={() => void (calls += 1)}
        />
      </ul>
      <DeltaFallbackBanner
        offer={{ step: STEP, reason: "Mismatch." }}
        isRunning={false}
        hasConnectedDevice={connected}
        onAcceptDeltaFallback={() => void (calls += 1)}
      />
    </>);
    draw(false);
    const cancelBtn = findButton(appRoot, "Cancel pending update");
    const fullBtn = findButton(appRoot, "Use full update");
    assert.deepEqual([cancelBtn.disabled, fullBtn.disabled], [true, true]);
    cancelBtn.click();
    fullBtn.click();
    assert.equal(calls, 0);
    draw(true);
    assert.deepEqual([cancelBtn.disabled, fullBtn.disabled], [false, false]);
    cancelBtn.click();
    fullBtn.click();
    assert.equal(calls, 2);
  });

  it("clamps transfer progress bounds, honors reduced motion, and handles unknown total bytes", () => {
    const { appRoot, root } = installTestDom();
    renderInAct(root, <TransferProgressBlock
      progress={makeProgress({
        percent: 46.6, bps: 12.5 * 1024 * 1024, xfer: 1.47,
        done: 512 * 1024 * 1024, total: 1024 ** 3,
      })} />);
    const bar = asHtmlElement(appRoot.querySelector('[role="progressbar"]'), "progressbar");
    assertAttrs(bar, ["aria-label", "aria-valuemin", "aria-valuemax", "aria-valuenow"],
      ["Sideloading package", "0", "100", "47"]);
    const fill = asHtmlElement(bar.children[0] ?? null, "fill");
    const fillCls = fill.getAttribute("class") ?? "";
    assert.equal(fill.style.width, "46.6%");
    assert.equal(fill.style.transitionProperty ?? "", "");
    assert.ok(fillCls.includes("transition-[width]") && fillCls.includes("motion-reduce:transition-none"));
    assert.ok((appRoot.querySelector("p")?.getAttribute("class") ?? "").includes("text-xs"));
    for (const label of [
      "512.0 MB / 1.00 GB", "12.5 MB/s", "Transfer: 1.47x",
      "Sideload finishes near 47% while the phone verifies the package.",
    ]) {
      assert.ok(appRoot.textContent.includes(label));
    }
    for (const badTotal of [0, -100, Number.NaN]) {
      renderInAct(root, <TransferProgressBlock
        progress={makeProgress({
          percent: 0, bps: 0, done: 12.5 * 1024 * 1024, total: badTotal,
        })} />);
      assert.ok(appRoot.textContent.includes("12.5 MB") && !appRoot.textContent.includes(" / "));
    }
    const clampCases: ReadonlyArray<readonly [TransferProgress, string, string]> = [
      [makeProgress({ percent: -25, bps: -10, xfer: Number.NaN, phase: "  " }),
        "0", "Transfer progress"],
      [makeProgress({ percent: 142.8, bps: Number.POSITIVE_INFINITY, xfer: -1 }),
        "100", "Sideloading package"],
      [makeProgress({ percent: Number.NaN, bps: 0 }), "0", "Sideloading package"],
    ];
    for (const [progress, expected, label] of clampCases) {
      renderInAct(root, <TransferProgressBlock progress={progress} />);
      const nextBar = asHtmlElement(appRoot.querySelector('[role="progressbar"]'), "progressbar");
      assertAttrs(nextBar, ["aria-valuenow", "aria-label"], [expected, label]);
      assert.ok(appRoot.textContent.includes("0.0 MB/s"));
      assert.equal(appRoot.textContent.includes("Transfer:"), false);
    }
  });
});
