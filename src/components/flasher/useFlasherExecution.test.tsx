// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import type { FlashStep, LiveDeviceInfo } from "@/lib/flasher/types";
import type { ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import { cleanupActiveTestDom, installTestDom, TestEvent } from "./domTestHarness";
import {
  CLAIM_ERR, createFakeUsb, createRunSpy, defer, dispatchEvent, expectCodename, flushTicks,
  makePlan, makeSession, makeUsbDevice, MOCK_USB, mountHook, PROGRESS, setVis, settleUi, SPEC,
  trackEventCount, withUsb,
} from "./useFlasherExecutionTestUtils";

describe("useFlasherExecution", () => {
  afterEach(cleanupActiveTestDom);

  it("gates destructive confirmation and rejects changed localFile or rebootTarget", async () => {
    const gate = defer<{ succeeded: boolean }>();
    const spy = createRunSpy(gate.promise);
    const { state } = mountHook({ executePlan: spy.executePlan });
    const fileA = new File(["aaaa"], "ota.zip", { lastModified: SPEC.ts });
    const fileB = new File(["bbbb"], "ota.zip", { lastModified: SPEC.ts });
    const clean = makePlan(
      { mode: "clean", requiresDestructiveConfirm: true },
      { localFile: fileA, rebootTarget: "recovery" }
    );
    const withStep = (step: Partial<FlashStep>) => makePlan(clean, { ...clean.steps[0], ...step });
    const stalePlans = [
      withStep({ localFile: fileB }),
      withStep({ rebootTarget: "bootloader" }),
    ];
    for (const stale of stalePlans) {
      act(() => state().handleStartFlash(clean));
      assert.equal(state().confirmOpen, true);
      act(() => state().handleConfirmFlash(stale));
      assert.deepEqual([state().confirmOpen, spy.count()], [false, 0]);
    }
    act(() => state().handleStartFlash(clean));
    act(() => state().handleCancelConfirm());
    assert.equal(state().confirmOpen, false);
    act(() => state().handleStartFlash(clean));
    act(() => state().handleConfirmFlash(clean));
    assert.deepEqual([state().isRunning, spy.count()], [true, 1]);
    gate.resolve({ succeeded: true });
    await settleUi();
    assert.equal(state().isRunning, false);
  });

  it("blocks handleStartFlash when WebUSB is unsupported alone", () => {
    const spy = createRunSpy();
    const { state } = mountHook({ isWebUsbSupported: () => false,
      getWebUsbUnsupportedReason: () => "No WebUSB", executePlan: spy.executePlan },
    { isBundleBlocked: false });
    act(() => state().handleStartFlash(makePlan()));
    const s = state();
    assert.deepEqual([s.webUsbSupported, s.webUsbReason, s.isRunning, spy.count()],
      [false, "No WebUSB", false, 0]);
  });

  it("blocks handleStartFlash while any USB command is active", async () => {
    const connectGate = defer<ConnectedUsbSession>();
    const probeGate = defer<LiveDeviceInfo>();
    const cancelGate = defer<void>();
    const rebootGate = defer<void>();
    const { session } = makeSession({ probe: () => probeGate.promise,
      cancel: () => cancelGate.promise, reboot: () => rebootGate.promise });
    const spy = createRunSpy();
    const { state } = mountHook({ requestUsbSession: () => connectGate.promise,
      executePlan: spy.executePlan });
    const check = async (start: () => Promise<void>, release: () => void) => {
      let pending = Promise.resolve();
      act(() => { pending = start(); });
      act(() => state().handleStartFlash(makePlan()));
      assert.equal(spy.count(), 0);
      release();
      await act(() => pending);
    };
    await check(() => state().handleConnectUsb(), () => connectGate.resolve(session));
    await check(() => state().handleRefreshDevice(), () => probeGate.resolve(session.info));
    await check(() => state().handleCancelSnapshot(), () => cancelGate.resolve(undefined));
    await check(() => state().handleReboot("bootloader"), () => rebootGate.resolve(undefined));
    act(() => state().handleStartFlash(makePlan()));
    await settleUi();
    assert.equal(spy.count(), 1);
  });

  it("tracks progress, step status, resetStepState, checkpoints, and cancel", async () => {
    const outcomes: string[] = [];
    const { state, logs } = mountHook({
      executePlan: async (plan, _get, _set, callbacks, signal) => {
        callbacks.onStepStatus("step-1", "running");
        callbacks.onProgress(PROGRESS);
        await callbacks.onWaitingUser(plan.steps[0], "Enter recovery");
        outcomes.push("continued");
        callbacks.onStepStatus("step-1", "failed", "Write failed");
        await callbacks.onWaitingUser(plan.steps[0], "Hold cancel").catch((err: unknown) => {
          outcomes.push(err instanceof DOMException ? err.name : "other");
        });
        return { succeeded: !signal.aborted };
      },
    });
    act(() => state().handleStartFlash(makePlan()));
    const runningState = state();
    assert.deepEqual(
      [
        runningState.stepStatuses["step-1"],
        runningState.progress?.percent,
        runningState.waitingPrompt?.prompt,
      ],
      ["running", SPEC.pct, "Enter recovery"]
    );
    act(() => state().resetStepState());
    assert.equal(state().stepStatuses["step-1"], "running");
    act(() => state().handleContinueCheckpoint());
    await settleUi();
    assert.equal(state().waitingPrompt?.prompt, "Hold cancel");
    act(() => state().handleCancelFlash());
    await settleUi();
    const finalState = state();
    assert.deepEqual(
      [
        outcomes,
        finalState.isRunning,
        finalState.progress,
        finalState.waitingPrompt,
        finalState.stepErrors["step-1"],
      ],
      [["continued", "AbortError"], false, null, null, "Write failed"]
    );
    assert.ok(logs.some((entry) => entry.includes("Cancellation requested")));
    act(() => state().resetStepState());
    assert.deepEqual([state().stepStatuses, state().stepErrors], [{}, {}]);
  });

  it("aborts in-flight run, settles checkpoint, and closes session on unmount", async () => {
    const { session, closedCount } = makeSession();
    const signals: AbortSignal[] = [];
    const settled: string[] = [];
    const { dom, refs, state } = mountHook({
      requestUsbSession: async () => session,
      executePlan: async (plan, getSession, _set, callbacks, signal) => {
        assert.equal(getSession(), session);
        signals.push(signal);
        await callbacks.onWaitingUser(plan.steps[0], "Waiting").catch((err: unknown) => {
          settled.push(err instanceof DOMException ? err.name : "other");
        });
        return { succeeded: false };
      },
    });
    await act(() => state().handleConnectUsb());
    act(() => state().handleStartFlash(makePlan()));
    act(() => dom.root.unmount());
    await settleUi();
    assert.deepEqual([signals[0]?.aborted, settled, closedCount(), refs.running.current],
      [true, ["AbortError"], 1, false]);
  });

  it("recovers unmount abort under StrictMode so connect and flash run", async () => {
    const { session } = makeSession();
    const spy = createRunSpy();
    const { refs, logs, state } = mountHook(
      { requestUsbSession: async () => session, executePlan: spy.executePlan }, undefined, true);
    assert.equal(refs.cleanups, 1);
    await act(() => state().handleConnectUsb());
    assert.equal(state().liveDevice?.mode, "fastboot");
    act(() => state().handleStartFlash(makePlan()));
    await settleUi();
    assert.deepEqual([spy.count(), spy.session()], [1, session]);
    assert.ok(logs.includes("success:Flash plan completed successfully."));
  });

  it("records delta fallback MD5 and dispatches recovery reboot actions", async () => {
    const { session, reboots } = makeSession();
    const { state, tracked } = mountHook({
      requestUsbSession: async () => session,
      executePlan: async (plan, _get, _set, callbacks) => {
        callbacks.onDeltaFallbackSuggested(plan.steps[0], "Source mismatch");
        return { succeeded: false, errorMessage: "Delta failed" };
      },
    });
    const deltaPlan = makePlan(undefined, { id: "delta-step", artifactMd5: SPEC.deltaMd5 });
    act(() => state().handleStartFlash(deltaPlan));
    await settleUi();
    assert.equal(state().deltaFallbackOffer?.reason, "Source mismatch");
    act(() => state().handleApplyRecoveryAction("fallback-full-ota"));
    assert.deepEqual(
      [state().deltaFallbackOffer, tracked.preferDelta, tracked.failedDeltaIds.has(SPEC.deltaMd5)],
      [null, false, true]
    );
    await act(() => state().handleConnectUsb());
    act(() => state().handleApplyRecoveryAction("reboot-bootloader"));
    await settleUi();
    assert.deepEqual(reboots, ["bootloader"]);
  });

  it("tracks mount/connect/pagehide/disconnect and cleans up on unmount", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const otherUsb = makeUsbDevice(SPEC.alt);
    const first = makeSession();
    const second = makeSession();
    const forgotten: USBDevice[] = [];
    const selected: string[] = [];
    await withUsb(fakeUsb, async () => {
      const { dom, logs, state } = mountHook({
        connectAuthorizedUsbSession: async (device) => (
          device === MOCK_USB ? first.session : second.session
        ),
        forgetUsbDevice: async (device) => { forgotten.push(device); },
      }, { autoSelectUsbDevice: (code) => { selected.push(code); } });
      assert.deepEqual([fakeUsb.connectListeners.size, fakeUsb.listeners.size], [1, 1]);
      await flushTicks();
      assert.deepEqual([state().liveDevice?.mode, selected], ["fastboot", ["cheetah"]]);
      await dispatchEvent(dom.window, "pagehide");
      assert.deepEqual([state().liveDevice, first.closedCount(), forgotten.length], [null, 1, 0]);
      await flushTicks(() => fakeUsb.emit("connect", otherUsb));
      assert.deepEqual([state().liveDevice?.mode, selected], ["fastboot", ["cheetah", "cheetah"]]);
      await flushTicks(() => fakeUsb.emit("disconnect", otherUsb));
      assert.deepEqual([state().liveDevice?.mode, second.closedCount(), forgotten],
        ["fastboot", 0, [otherUsb]]);
      await flushTicks(() => fakeUsb.emit("disconnect", MOCK_USB));
      assert.deepEqual([state().liveDevice, second.closedCount(), forgotten],
        [null, 1, [otherUsb, MOCK_USB]]);
      assert.ok(logs.includes("warn:Phone disconnected."));
      act(() => dom.root.unmount());
      assert.deepEqual([fakeUsb.connectListeners.size, fakeUsb.listeners.size], [0, 0]);
    });
  });

  it("exposes connectError on failed USB connect and clears it on success", async () => {
    const { session } = makeSession();
    let calls = 0;
    const { state } = mountHook({
      requestUsbSession: async () => {
        calls += 1;
        if (calls === 1) throw CLAIM_ERR;
        return session;
      },
    });
    assert.equal(state().connectError, null);
    await act(() => state().handleConnectUsb());
    assert.equal(state().connectError, CLAIM_ERR.message);
    await act(() => state().handleConnectUsb());
    assert.deepEqual([state().connectError, state().liveDevice?.mode], [null, "fastboot"]);
  });

  it("auto-reconnects on focus after UsbInterfaceClaimError and clears connectError", async () => {
    const fakeUsb = createFakeUsb();
    const { session } = makeSession();
    let authCalls = 0;
    await withUsb(fakeUsb, async () => {
      const { dom, state } = mountHook({
        requestUsbSession: async () => { throw CLAIM_ERR; },
        connectAuthorizedUsbSession: async () => {
          authCalls += 1;
          return session;
        },
      });
      await flushTicks();
      fakeUsb.devices = [MOCK_USB];
      await act(() => state().handleConnectUsb());
      assert.equal(state().connectError, CLAIM_ERR.message);
      setVis(dom.document, "hidden");
      await dispatchEvent(dom.document, "visibilitychange");
      assert.equal(authCalls, 0);
      await dispatchEvent(dom.window, "focus");
      assert.deepEqual([authCalls, state().connectError, state().liveDevice?.mode],
        [1, null, "fastboot"]);
      const probes = fakeUsb.getDevicesCalls;
      await flushTicks(() => fakeUsb.emit("disconnect", MOCK_USB));
      await dispatchEvent(dom.window, "focus");
      assert.equal(fakeUsb.getDevicesCalls, probes);
    });
  });

  it("deduplicates concurrent visibilitychange and focus probes and error logs", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const { session } = makeSession();
    const gate = defer<USBDevice[]>();
    let getDevicesCalls = 0;
    let authCalls = 0;
    let shouldFail = true;
    fakeUsb.getDevices = () => {
      getDevicesCalls += 1;
      return getDevicesCalls === 2 ? gate.promise : Promise.resolve([MOCK_USB]);
    };
    await withUsb(fakeUsb, async () => {
      const { dom, logs, state } = mountHook({
        connectAuthorizedUsbSession: async () => {
          authCalls += 1;
          if (shouldFail) throw CLAIM_ERR;
          return session;
        },
      });
      const errorCount = () => logs.filter((entry) => entry.startsWith("error:")).length;
      await flushTicks();
      assert.deepEqual([state().connectError, errorCount()], [CLAIM_ERR.message, 1]);
      setVis(dom.document, "visible");
      await flushTicks(() => {
        dom.document.dispatchEvent(new TestEvent("visibilitychange"));
        dom.window.dispatchEvent(new TestEvent("focus"));
      });
      assert.equal(getDevicesCalls, 2);
      gate.resolve([MOCK_USB]);
      await flushTicks();
      assert.deepEqual([authCalls, state().connectError, errorCount()], [2, CLAIM_ERR.message, 1]);
      shouldFail = false;
      await dispatchEvent(dom.document, "visibilitychange");
      assert.deepEqual([authCalls, state().connectError, state().liveDevice?.mode],
        [3, null, "fastboot"]);
    });
  });

  it("does not probe USB on focus when idle with no prior connectError", async () => {
    const fakeUsb = createFakeUsb();
    let authCalls = 0;
    await withUsb(fakeUsb, async () => {
      const { dom, state } = mountHook({
        connectAuthorizedUsbSession: async () => {
          authCalls += 1;
          return null;
        },
      });
      await flushTicks();
      assert.deepEqual([fakeUsb.getDevicesCalls, state().connectError], [1, null]);
      fakeUsb.devices = [MOCK_USB];
      setVis(dom.document, "visible");
      await flushTicks(() => {
        dom.window.dispatchEvent(new TestEvent("focus"));
        dom.document.dispatchEvent(new TestEvent("visibilitychange"));
      });
      assert.deepEqual([fakeUsb.getDevicesCalls, authCalls], [1, 0]);
    });
  });

  it("removes focus and visibilitychange listeners on unmount", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const dom = installTestDom();
    const focusCount = trackEventCount(dom.window, "focus");
    const visCount = trackEventCount(dom.document, "visibilitychange");
    await withUsb(fakeUsb, async () => {
      const { logs } = mountHook(
        { connectAuthorizedUsbSession: async () => { throw CLAIM_ERR; } },
        undefined, false, undefined, dom
      );
      assert.deepEqual([focusCount(), visCount()], [1, 1]);
      await flushTicks();
      assert.ok(logs.includes(`error:${CLAIM_ERR.message}`));
      act(() => dom.root.unmount());
      assert.deepEqual([focusCount(), visCount()], [0, 0]);
      const callsAtUnmount = fakeUsb.getDevicesCalls;
      setVis(dom.document, "visible");
      dom.window.dispatchEvent(new TestEvent("focus"));
      dom.document.dispatchEvent(new TestEvent("visibilitychange"));
      assert.equal(fakeUsb.getDevicesCalls, callsAtUnmount);
    });
  });

  it("auto-connects authorized USB device on initial mount under StrictMode", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const { session } = makeSession();
    const firstGate = defer<USBDevice[]>();
    let getDevicesCalls = 0;
    let authCalls = 0;
    fakeUsb.getDevices = () => {
      getDevicesCalls += 1;
      return getDevicesCalls === 1 ? firstGate.promise : Promise.resolve([...fakeUsb.devices]);
    };
    await withUsb(fakeUsb, async () => {
      const { refs, state } = mountHook({
        connectAuthorizedUsbSession: async (device) => {
          authCalls += 1;
          return device === MOCK_USB ? session : null;
        },
      }, undefined, true);
      assert.deepEqual([refs.cleanups, getDevicesCalls, authCalls], [1, 1, 0]);
      await flushTicks(() => firstGate.resolve([MOCK_USB]));
      await flushTicks();
      assert.deepEqual([getDevicesCalls, authCalls, state().liveDevice?.mode], [2, 1, "fastboot"]);
      assert.equal(state().connectError, null);
    });
  });

  it("stops focus reprobes after 3 attempts and resets on manual connect", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const { session } = makeSession();
    let authCalls = 0;
    let requestCalls = 0;
    let shouldFail = true;
    await withUsb(fakeUsb, async () => {
      const { dom, state } = mountHook({
        connectAuthorizedUsbSession: async () => {
          authCalls += 1;
          if (shouldFail) throw CLAIM_ERR;
          return session;
        },
        requestUsbSession: async () => {
          requestCalls += 1;
          throw CLAIM_ERR;
        },
      });
      await flushTicks();
      setVis(dom.document, "visible");
      await dispatchEvent(dom.window, "focus");
      await dispatchEvent(dom.document, "visibilitychange");
      assert.equal(authCalls, 3);
      await dispatchEvent(dom.window, "focus");
      assert.equal(authCalls, 3);
      await act(() => state().handleConnectUsb());
      assert.equal(requestCalls, 1);
      shouldFail = false;
      await dispatchEvent(dom.window, "focus");
      assert.deepEqual([authCalls, state().connectError, state().liveDevice?.mode],
        [4, null, "fastboot"]);
    });
  });

  it("caps mismatched same-device bounces at 3 and resets on a new device", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const otherUsb = makeUsbDevice(SPEC.alt, "S2");
    const wrong = makeSession({ usbDevice: MOCK_USB, codename: "panther" });
    const right = makeSession({ usbDevice: otherUsb, codename: "cheetah" });
    let authCalls = 0;
    await withUsb(fakeUsb, async () => {
      const { state } = mountHook({
        connectAuthorizedUsbSession: async (device) => {
          authCalls += 1;
          return device === MOCK_USB ? wrong.session : right.session;
        },
      }, undefined, false, expectCodename("cheetah"));
      await flushTicks();
      for (let index = 0; index < 4; index += 1) {
        await flushTicks(() => fakeUsb.emit("disconnect", MOCK_USB));
        await flushTicks(() => fakeUsb.emit("connect", MOCK_USB));
      }
      assert.deepEqual([authCalls, state().liveDevice], [3, null]);
      fakeUsb.devices = [otherUsb];
      await flushTicks(() => fakeUsb.emit("connect", otherUsb));
      assert.deepEqual([authCalls, state().liveDevice?.codename], [4, "cheetah"]);
      await flushTicks(() => fakeUsb.emit("disconnect", otherUsb));
      fakeUsb.devices = [MOCK_USB];
      await flushTicks(() => fakeUsb.emit("connect", MOCK_USB));
      assert.equal(authCalls, 5);
    });
  });

  it("resets the 3-attempt cap when expectedDeviceCodename changes", async () => {
    const fakeUsb = createFakeUsb([MOCK_USB]);
    const larry = makeSession({ usbDevice: MOCK_USB, codename: "larry" });
    const cheetah = makeSession({ usbDevice: MOCK_USB, codename: "cheetah" });
    let authCalls = 0;
    let nextSession = larry.session;
    await withUsb(fakeUsb, async () => {
      const { refs, state, rerender } = mountHook({
        connectAuthorizedUsbSession: async () => {
          authCalls += 1;
          return nextSession;
        },
      }, undefined, false, expectCodename("oriole"));
      await flushTicks();
      for (let index = 0; index < 3; index += 1) {
        await flushTicks(() => fakeUsb.emit("disconnect", MOCK_USB));
        await flushTicks(() => fakeUsb.emit("connect", MOCK_USB));
      }
      assert.deepEqual([authCalls, state().liveDevice], [3, null]);
      rerender(expectCodename("oriole"));
      await flushTicks(() => fakeUsb.emit("connect", MOCK_USB));
      assert.deepEqual([authCalls, state().liveDevice], [3, null]);
      nextSession = cheetah.session;
      rerender(expectCodename("cheetah"));
      await flushTicks(() => fakeUsb.emit("connect", MOCK_USB));
      assert.deepEqual([authCalls, state().liveDevice?.codename, refs.cleanups],
        [4, "cheetah", 0]);
    });
  });
});
