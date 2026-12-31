// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type {
  DeviceFlashProfile, FlashPlan, FlashStep, LiveDeviceInfo, LogEntry, PreFlightIssue,
  PreFlightRecoveryAction, StepRuntimeStatus,
} from "@/lib/flasher/types";
import type { QuickRebootTarget } from "./flasherFallbackActions";
import DefaultPlanAndExecutionPanel, {
  isStepRebootSupported, PlanAndExecutionPanel, resolveStepRebootTarget,
  type PlanAndExecutionPanelProps,
} from "./PlanAndExecutionPanel";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestHtmlElement, type TestNode,
} from "./domTestHarness";

function makeStep(id: string, overrides: Partial<FlashStep> = {}): FlashStep {
  return {
    id,
    type: "fastboot-flash",
    title: `Step ${id}`,
    detail: `Detail for ${id}.`,
    ...overrides,
  };
}

function makePlan(overrides: Partial<FlashPlan> = {}): FlashPlan {
  return {
    deviceCodename: "cheetah",
    mode: "clean",
    topology: "ab-vab",
    issues: [],
    steps: [makeStep("boot"), makeStep("sideload")],
    cliCommands: ["fastboot flash boot boot.img"],
    requiresDestructiveConfirm: false,
    destructiveSummary: null,
    ...overrides,
  };
}

function makeIssue(
  id: string, severity: PreFlightIssue["severity"], recoveryAction?: PreFlightRecoveryAction
): PreFlightIssue {
  return {
    id,
    severity,
    title: `Issue ${id}`,
    detail: `Details for ${id}.`,
    recoveryAction,
  };
}

function makeLog(id: number, level: LogEntry["level"], message: string): LogEntry {
  return {
    id,
    timestamp: `12:00:0${id}`,
    level,
    message,
  };
}

function makeLiveDevice(overrides: Partial<LiveDeviceInfo> = {}): LiveDeviceInfo {
  return {
    mode: "adb-device", serial: "SER1", product: "cheetah", codename: "cheetah",
    bootloaderUnlocked: true, secure: true, maxDownloadSize: 0x10000000, slotCount: 2,
    currentSlot: "a", isUserspace: false, hasDynamicPartitions: true, isVirtualAb: true,
    snapshotUpdateStatus: null, superPartitionName: "super", installedVersion: null,
    installedDisplayVersion: null, installedFlavor: null, installedReleaseType: null,
    installedIncremental: null, installedBuildDateUtc: null, detectedTopology: "ab-vab",
    rawProperties: {}, ...overrides,
  };
}

function makeProfile(overrides: Partial<DeviceFlashProfile> = {}): DeviceFlashProfile {
  return {
    codename: "cheetah", topology: "ab-vab", supportsFastboot: true,
    supportsDynamicPartitions: true, supportsVirtualAb: true, bootstrapPartitions: [],
    supportsWipeSuper: false, wipeSuperRecommendedFromStock: false,
    recoveryEntry: "fastboot-reboot-recovery", recoveryEntryHint: "", notes: [],
    source: "registry", ...overrides,
  };
}

function findButtons(container: TestNode, label: string): TestHtmlElement[] {
  return container.querySelectorAll("button").filter((node): node is TestHtmlElement =>
    node instanceof TestHtmlElement && node.textContent.includes(label)
  );
}

function clickButton(container: TestNode, label: string): TestHtmlElement {
  const button = asHtmlElement(findButtons(container, label)[0] ?? null, `button "${label}"`);
  button.click();
  return button;
}

function mountPanel(overrides: Partial<PlanAndExecutionPanelProps> = {}) {
  const dom = installTestDom();
  const calls: string[] = [];
  const record = (eventName: string) => () => {
    calls.push(eventName);
  };
  const baseProps: PlanAndExecutionPanelProps = {
    plan: makePlan(),
    stepStatuses: {},
    stepErrors: {},
    isRunning: false,
    waitingPrompt: null,
    progress: null,
    logs: [],
    webUsbSupported: true,
    hasConnectedDevice: true,
    deltaFallbackOffer: null,
    onStartFlash: record("start"),
    onCancelFlash: record("cancel"),
    onContinueCheckpoint: record("continue"),
    onConnectUsb: record("connect"),
    onApplyRecoveryAction: (action) => {
      calls.push(`recover:${action}`);
    },
    onAcceptDeltaFallback: record("fallback"),
    onClearLogs: record("clear"),
  };
  const rerender = (next: Partial<PlanAndExecutionPanelProps> = {}) => {
    renderInAct(dom.root, <PlanAndExecutionPanel {...baseProps} {...overrides} {...next} />);
  };
  rerender();
  return [dom.appRoot, calls, rerender] as const;
}

describe("PlanAndExecutionPanel", () => {
  afterEach(cleanupActiveTestDom);

  it("renders empty state, ordered step statuses, safe sizes, and heading scale", () => {
    assert.equal(DefaultPlanAndExecutionPanel, PlanAndExecutionPanel);
    const [appRoot, calls, rerender] = mountPanel({
      plan: null, hasConnectedDevice: false, webUsbSupported: false,
    });
    assert.ok(appRoot.textContent.includes("WebUSB is not available in this browser."));
    assert.equal(appRoot.textContent.includes("Connect your phone to load builds"), false);
    rerender({ plan: null, hasConnectedDevice: false, webUsbSupported: true });
    assert.ok(appRoot.textContent.includes("Connect your phone to load builds and install steps."));
    assert.equal(appRoot.querySelector("h2")?.textContent, "Install");
    assert.equal(appRoot.querySelector("ol"), null);
    const logsBtn = clickButton(appRoot, "Logs");
    assert.deepEqual([logsBtn.disabled, logsBtn.getAttribute("aria-expanded")], [false, "true"]);
    rerender({ plan: null, hasConnectedDevice: true });
    assert.ok(appRoot.textContent.includes("Choose a build above to see the install steps."));
    const statuses: readonly StepRuntimeStatus[] = [
      "done", "running", "waiting-user", "failed", "skipped",
    ];
    const sizes = [64 * 1024 * 1024, Number.POSITIVE_INFINITY, -512, 0, Number.NaN];
    const steps = statuses.map((status, index) => makeStep(status, {
      partition: index === 0 ? "boot" : undefined, slotPolicy: index === 0 ? "all" : undefined,
      artifactSize: sizes[index],
    }));
    const statusMap = Object.fromEntries(statuses.map((s): [string, StepRuntimeStatus] => [s, s]));
    rerender({ plan: makePlan({ steps }), stepStatuses: statusMap,
      stepErrors: { failed: "Write timed out." } });
    const items = asHtmlElement(appRoot.querySelector("ol"), "step list").querySelectorAll("li");
    assert.deepEqual(items.map((item) => item.getAttribute("aria-current")),
      [null, "step", "step", null, null]);
    assert.ok(appRoot.textContent.includes("1 of 5 steps complete"));
    assert.ok(items[0].textContent.includes("64.0 MB") && items[0].textContent.includes("slots a"));
    assert.ok(items[2].textContent.includes("Action needed"));
    assert.equal(appRoot.textContent.includes("0 B"), false);
    assert.equal(appRoot.querySelector('[role="alert"]')?.textContent, "Write timed out.");
    assert.ok(appRoot.querySelector("section")?.getAttribute("class")?.includes("p-5"));
    assert.ok(appRoot.querySelector("h2")?.getAttribute("class")?.includes("text-base"));
    assert.ok(appRoot.querySelector("h3")?.getAttribute("class")?.includes("text-sm"));
    assert.equal(calls.length, 0);
  });

  it("checks Start flashing across blockers, USB state, empty steps, and ready state", () => {
    const [appRoot, calls, rerender] = mountPanel();
    assert.equal(appRoot.textContent.includes("steps complete"), false);
    assert.equal(appRoot.textContent.includes("Pending"), false);
    rerender({ webUsbSupported: false });
    assert.equal(clickButton(appRoot, "Start flashing").disabled, true);
    assert.equal(findButtons(appRoot, "Connect phone").length, 0);
    assert.ok(appRoot.querySelector('[role="status"]')?.textContent.includes("Chrome, Edge"));
    const twoBlockers = [makeIssue("b1", "blocker"), makeIssue("b2", "blocker")];
    const cases: ReadonlyArray<readonly [Partial<PlanAndExecutionPanelProps>, string]> = [
      [{ plan: makePlan({ issues: [makeIssue("b1", "blocker")] }) }, "Fix 1 issue above"],
      [{ plan: makePlan({ issues: twoBlockers }) }, "Fix 2 issues above"],
      [{ hasConnectedDevice: false }, "Connect your phone over USB to start."],
      [{ plan: makePlan({ steps: [] }) }, "No steps are available for this build."],
    ];
    for (const [patch, reason] of cases) {
      rerender(patch);
      assert.equal(clickButton(appRoot, "Start flashing").disabled, true);
      assert.ok(appRoot.textContent.includes(reason));
    }
    assert.equal(appRoot.querySelector("ol"), null);
    rerender({ hasConnectedDevice: false });
    assert.equal(findButtons(appRoot, "Connect phone").length, 0);
    assert.equal(findButtons(appRoot, "Check device").length, 0);
    rerender({
      hasConnectedDevice: false,
      waitingPrompt: { step: makeStep("wait"), prompt: "Enter recovery." },
    });
    assert.equal(clickButton(appRoot, "Start flashing").disabled, true);
    assert.ok(appRoot.textContent.includes("Finish the current prompt"));
    assert.equal(findButtons(appRoot, "Connect phone").length, 0);
    clickButton(appRoot, "Check device");
    rerender({ plan: makePlan({ issues: [makeIssue("w1", "warning")] }) });
    const readyBtn = clickButton(appRoot, "Start flashing");
    assert.deepEqual([readyBtn.disabled, readyBtn.getAttribute("type")], [false, "button"]);
    assert.ok((readyBtn.getAttribute("class") ?? "").includes("rounded-full"));
    assert.deepEqual(calls, ["connect", "start"]);
  });

  it("renders running controls, transfer progress, and checkpoint actions", () => {
    const [appRoot, calls, rerender] = mountPanel({
      isRunning: true,
      progress: {
        phase: "Flashing system",
        transferredBytes: 512 * 1024 * 1024,
        totalBytes: 1024 ** 3,
        percent: 50,
        bytesPerSecond: 20 * 1024 * 1024,
      },
    });
    assert.ok(appRoot.textContent.includes("0 of 2 steps complete"));
    assert.equal(findButtons(appRoot, "Start flashing").length, 0);
    assert.equal(findButtons(appRoot, "Connect phone").length, 0);
    assert.ok(
      appRoot.querySelector('[role="status"]')?.textContent.includes("Keep your phone connected")
    );
    const progressBar = asHtmlElement(appRoot.querySelector('[role="progressbar"]'), "progress");
    assert.equal(progressBar.getAttribute("aria-valuenow"), "50");
    const stopBtn = clickButton(appRoot, "Stop flashing");
    assert.ok((stopBtn.getAttribute("class") ?? "").includes("rounded-full"));
    rerender({
      waitingPrompt: {
        step: makeStep("sideload"),
        prompt: "Select Apply update from ADB.",
      },
    });
    assert.ok(appRoot.textContent.includes("Select Apply update from ADB."));
    clickButton(appRoot, "Continue");
    clickButton(appRoot, "Check device");
    assert.deepEqual(calls, ["cancel", "continue", "connect"]);
  });

  it("connects recovery actions and disables them while running or disconnected", () => {
    const [appRoot, calls, rerender] = mountPanel({
      plan: makePlan({
        issues: [
          makeIssue("snap", "blocker", "cancel-snapshot"),
          makeIssue("mode", "warning", "reboot-bootloader"),
        ],
      }),
      deltaFallbackOffer: {
        step: makeStep("delta"),
        reason: "Base mismatch.",
      },
    });
    assert.equal(appRoot.textContent.includes("Pre-Flight Checks"), false);
    const alerts = appRoot.querySelectorAll('[role="alert"]');
    assert.ok(alerts.some((node) => node.textContent.includes("Issue snap")));
    assert.ok(alerts.some((node) => node.textContent.includes("Base mismatch.")));
    clickButton(appRoot, "Cancel pending update");
    clickButton(appRoot, "Reboot to bootloader");
    clickButton(appRoot, "Use full update");
    rerender({ isRunning: true });
    assert.equal(clickButton(appRoot, "Use full update").disabled, true);
    assert.equal(clickButton(appRoot, "Cancel pending update").disabled, true);
    rerender({ isRunning: false, hasConnectedDevice: false });
    assert.equal(clickButton(appRoot, "Use full update").disabled, true);
    assert.equal(clickButton(appRoot, "Cancel pending update").disabled, true);
    assert.equal(clickButton(appRoot, "Reboot to bootloader").disabled, true);
    assert.equal(clickButton(appRoot, "Logs").disabled, false);
    assert.deepEqual(calls, ["recover:cancel-snapshot", "recover:reboot-bootloader", "fallback"]);
  });

  it("connects manual commands drawer, logs drawer, and prototype-safe step state", () => {
    const commands = ["fastboot flash boot boot.img", "fastboot reboot"];
    const [appRoot, calls, rerender] = mountPanel({
      plan: makePlan({
        steps: [makeStep("toString"), makeStep("constructor")],
        cliCommands: commands,
      }),
      stepStatuses: JSON.parse('{"toString":"failed","constructor":"toString"}'),
      stepErrors: {},
      logs: [makeLog(1, "info", "Connected device"), makeLog(2, "error", "Flash failed")],
    });
    assert.ok(appRoot.textContent.includes("Failed"));
    assert.equal(appRoot.textContent.includes("Pending"), false);
    assert.equal(appRoot.textContent.includes("function toString"), false);
    assert.equal(appRoot.querySelector('[role="alert"]'), null);
    rerender({
      stepStatuses: Object.fromEntries<StepRuntimeStatus>([["constructor", "failed"]]),
      stepErrors: { constructor: "   " },
    });
    assert.equal(appRoot.querySelector('[role="alert"]'), null);
    const cliToggle = clickButton(appRoot, "Manual commands");
    assert.equal(cliToggle.getAttribute("aria-expanded"), "true");
    assert.equal(appRoot.querySelector("code")?.textContent, commands.join("\n"));
    clickButton(appRoot, "Logs");
    const logBox = asHtmlElement(appRoot.querySelector('[role="log"]'), "logs");
    assert.ok(logBox.textContent.includes("Connected") && logBox.textContent.includes("failed"));
    clickButton(appRoot, "Clear");
    assert.deepEqual(calls, ["clear"]);
  });

  it("auto-expands Logs on new error entry, tints collapsed error badge, and allows collapse",
    () => {
      const [appRoot, , rerender] = mountPanel({ logs: [] });
      const logsToggle = () => asHtmlElement(findButtons(appRoot, "Logs")[0] ?? null, "Logs");
      assert.equal(logsToggle().getAttribute("aria-expanded"), "false");
      rerender({ logs: [makeLog(1, "info", "Connected device")] });
      assert.equal(logsToggle().getAttribute("aria-expanded"), "false");
      const errLogs = [makeLog(1, "info", "Connected device"), makeLog(2, "error", "Claim failed")];
      rerender({ logs: errLogs });
      assert.equal(logsToggle().getAttribute("aria-expanded"), "true");
      assert.ok(appRoot.querySelector('[role="log"]')?.textContent.includes("Claim failed"));
      logsToggle().click();
      assert.equal(logsToggle().getAttribute("aria-expanded"), "false");
      const pill = logsToggle().querySelectorAll("span")
        .find((el) => (el.getAttribute("class") ?? "").includes("text-red-300"));
      assert.ok(pill !== undefined && (pill.textContent ?? "").includes("2"));
      const infoLog = makeLog(3, "info", "Retrying");
      rerender({ logs: [...errLogs, infoLog] });
      assert.equal(logsToggle().getAttribute("aria-expanded"), "false");
      rerender({ logs: [...errLogs, infoLog, makeLog(4, "error", "Failed")] });
      assert.equal(logsToggle().getAttribute("aria-expanded"), "true");
    });

  it("resolves step reboot targets across step types, modes, and disconnect", () => {
    const profile = makeProfile();
    const adb = makeLiveDevice({ mode: "adb-device" });
    const fb = makeLiveDevice({ mode: "fastboot" });
    const fbd = makeLiveDevice({ mode: "fastbootd", isUserspace: true });
    const rec = makeLiveDevice({ mode: "adb-recovery" });
    const sl = makeLiveDevice({ mode: "adb-sideload" });
    const off = makeLiveDevice({ mode: "disconnected" });
    const cases: ReadonlyArray<readonly [FlashStep, LiveDeviceInfo | null,
      QuickRebootTarget | null]> = [
      [makeStep("r1", { type: "reboot-device", rebootTarget: "recovery" }), fb, "recovery"],
      [makeStep("r2", { type: "reboot-device", rebootTarget: "sideload" }), adb, "sideload"],
      [makeStep("r3", { type: "reboot-device", rebootTarget: "sideload-auto-reboot" }),
        adb, "sideload"],
      [makeStep("r4", { type: "reboot-device", rebootTarget: "bootloader" }), fb, null],
      [makeStep("r5", { type: "reboot-device", rebootTarget: "bootloader" }), adb, "bootloader"],
      [makeStep("complete", { type: "complete" }), fb, "system"],
      [makeStep("complete", { type: "complete" }), adb, null],
      [makeStep("enter-adb-sideload", { type: "manual-checkpoint" }), adb, "sideload"],
      [makeStep("format-data-and-sideload", { type: "manual-checkpoint" }), adb, "sideload"],
      [makeStep("local-enter-sideload", { type: "manual-checkpoint" }), rec, "sideload"],
      [makeStep("enter-adb-sideload", { type: "manual-checkpoint" }), sl, null],
      [makeStep("manual-enter-recovery", { type: "manual-checkpoint" }), fb, "recovery"],
      [makeStep("manual-reboot-recovery-keys", { type: "manual-checkpoint" }), fb, "recovery"],
      [makeStep("manual-enter-recovery", { type: "manual-checkpoint" }), rec, null],
      [makeStep("logical", { requiredUsbMode: ["fastbootd"] }), fb, "fastboot"],
      [makeStep("logical", { requiredUsbMode: ["fastbootd"] }), fbd, null],
      [makeStep("both", { requiredUsbMode: ["fastboot", "fastbootd"] }), adb, null],
      [makeStep("complete", { type: "complete" }), null, null],
      [makeStep("complete", { type: "complete" }), off, null],
    ];
    for (const [step, live, expected] of cases) {
      assert.equal(resolveStepRebootTarget(step, live, profile), expected, step.id);
    }
  });

  it("checks reboot support for Samsung, key-entry recovery, sideload, and fastboot", () => {
    const allTargets: readonly QuickRebootTarget[] = [
      "bootloader", "fastboot", "recovery", "sideload", "system",
    ];
    const samLive = makeLiveDevice({ detectedTopology: "samsung-recovery-only" });
    const adb = makeLiveDevice({ mode: "adb-device" });
    const fb = makeLiveDevice({ mode: "fastboot" });
    const fbd = makeLiveDevice({ mode: "fastbootd", isUserspace: true });
    const noFbCases: ReadonlyArray<readonly [LiveDeviceInfo, DeviceFlashProfile]> = [
      [samLive, makeProfile()],
      [adb, makeProfile({ topology: "samsung-recovery-only" })],
      [adb, makeProfile({ supportsFastboot: false })],
    ];
    for (const [live, prof] of noFbCases) {
      const actual = allTargets.map((target) => isStepRebootSupported(target, live, prof));
      assert.deepEqual(actual, [false, false, true, true, true]);
    }
    const keyEntries: readonly DeviceFlashProfile["recoveryEntry"][] = [
      "manual-keys", "fastboot-reboot-keys",
    ];
    for (const entry of keyEntries) {
      const prof = makeProfile({ recoveryEntry: entry });
      assert.equal(isStepRebootSupported("recovery", fb, prof), false);
      assert.equal(isStepRebootSupported("recovery", adb, prof), true);
      assert.equal(resolveStepRebootTarget(makeStep("manual-enter-recovery"), fb, prof), null);
    }
    assert.equal(isStepRebootSupported("recovery", fb, makeProfile()), true);
    assert.equal(isStepRebootSupported("sideload", fb, makeProfile()), false);
    assert.equal(isStepRebootSupported("sideload", fbd, makeProfile()), false);
    const blockedModes: readonly LiveDeviceInfo["mode"][] = ["adb-sideload", "disconnected"];
    for (const mode of blockedModes) {
      const live = makeLiveDevice({ mode });
      for (const target of allTargets) {
        assert.equal(isStepRebootSupported(target, live, makeProfile()), false, mode);
      }
    }
  });

  it("renders inline step reboot buttons and disables them while busy", () => {
    const plan = makePlan({
      steps: [
        makeStep("manual-enter-recovery", { type: "manual-checkpoint" }),
        makeStep("complete", { type: "complete" }),
      ],
    });
    const [appRoot, calls, rerender] = mountPanel({
      plan,
      liveDevice: makeLiveDevice({ mode: "fastboot" }),
      profile: makeProfile(),
    });
    assert.equal(findButtons(appRoot, "Reboot to recovery").length, 0);
    const onRequestReboot = (target: QuickRebootTarget) => {
      calls.push(`reboot:${target}`);
    };
    rerender({ onRequestReboot });
    clickButton(appRoot, "Reboot to recovery");
    clickButton(appRoot, "Reboot to system");
    assert.deepEqual(calls, ["reboot:recovery", "reboot:system"]);
    rerender({ onRequestReboot, isRunning: true });
    assert.equal(clickButton(appRoot, "Reboot to recovery").disabled, true);
    assert.equal(clickButton(appRoot, "Reboot to system").disabled, true);
    rerender({ onRequestReboot, isRunning: false, isConnecting: true });
    assert.equal(clickButton(appRoot, "Reboot to recovery").disabled, true);
    assert.equal(clickButton(appRoot, "Reboot to system").disabled, true);
    rerender({ onRequestReboot, isConnecting: false, hasConnectedDevice: false });
    assert.equal(findButtons(appRoot, "Reboot to recovery").length, 0);
    assert.equal(findButtons(appRoot, "Reboot to system").length, 0);
    rerender({
      onRequestReboot,
      hasConnectedDevice: true,
      liveDevice: makeLiveDevice({ mode: "adb-device" }),
      profile: makeProfile({ recoveryEntry: "manual-keys" }),
    });
    assert.equal(findButtons(appRoot, "Reboot to recovery").length, 1);
    assert.equal(findButtons(appRoot, "Reboot to system").length, 0);
  });

  it("disables start and delta fallback while connecting and omits missing manual command text", () => {
    const step = makeStep("sideload");
    const [appRoot, calls, rerender] = mountPanel({
      plan: makePlan({ steps: [step], cliCommands: [] }),
      isConnecting: true,
      deltaFallbackOffer: { step, reason: "Delta mismatch." },
    });
    const startBtn = clickButton(appRoot, "Start flashing");
    const fallbackBtn = clickButton(appRoot, "Use full update");
    assert.equal(startBtn.disabled, true);
    assert.equal(fallbackBtn.disabled, true);
    assert.equal(calls.length, 0);
    assert.ok(appRoot.textContent.includes("Wait for the device check to finish before starting."));
    rerender({ isConnecting: false, webUsbSupported: false });
    assert.ok(appRoot.textContent.includes("USB flashing requires Chrome, Edge, or Brave."));
    assert.equal(appRoot.textContent.includes("Use the manual commands below."), false);
  });
});
