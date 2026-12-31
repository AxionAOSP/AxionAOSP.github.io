// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildLiveDeviceInfoFromProps } from "./adbProps";
import { FASTBOOT_USB_FILTER } from "./fastbootProtocol";
import {
  ALL_REBOOT_MODES, CHECKPOINT_WAIT_MS, IDLE_WAIT_MS, REBOOT_WAIT_MS, RECONNECT_POLL_MS,
  closeAndClearSession, ensureSessionMode, formatExecutionError, formatRequiredModePrompt,
  hasUsableMode, isAbortError, requestUserCheckpoint, sleepWithAbort, tryReconnectSession,
  waitWithAbort, type RunnerSessionContext,
} from "./runnerSession";
import type { FlashStep, LiveDeviceInfo, LogEntry, UsbConnectionMode } from "./types";
import { requestAndConnectUsbDevice, type ConnectedUsbSession } from "./webusbTransport";

const STEP: FlashStep = { id: "cp", type: "manual-checkpoint", title: "T", detail: "Switch." };
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const assertAbort = (op: Promise<unknown>) => assert.rejects(op, { name: "AbortError" });
type SessionOpts = {
  opened?: boolean;
  kind?: "fastboot" | "adb";
  ready?: boolean;
  isClosed?: boolean;
  onClose?: () => Promise<void>;
};
type ContextOpts = {
  session?: ConnectedUsbSession | null;
  signal?: AbortSignal;
  lastRebootAt?: number | null;
  onWaitingUser?: RunnerSessionContext["onWaitingUser"];
};
type RuntimeOpts = {
  startNow?: number;
  autoAdvance?: boolean;
  onTimer?: (delay: number, id: number) => void;
  devices?: USBDevice[];
  onGetDevices?: () => Promise<USBDevice[]>;
  onDisconnectAttach?: (count: number) => void;
};
type MockRuntime = {
  delays: number[];
  activeTimers: Set<number>;
  clearedTimers: number[];
  getListeners(): number;
  getDetaches(): number;
};
function makeSession(mode: UsbConnectionMode, opts?: SessionOpts): ConnectedUsbSession {
  const kind = opts?.kind ?? (mode === "fastboot" || mode === "fastbootd" ? "fastboot" : "adb");
  const ready = opts?.ready ?? true;
  return {
    kind, usbDevice: { opened: opts?.opened ?? true } as unknown as USBDevice,
    ...(kind === "fastboot" && ready ? { fastboot: {} as ConnectedUsbSession["fastboot"] } : {}),
    ...(kind === "adb" && ready ? { adb: {} as ConnectedUsbSession["adb"] } : {}),
    ...(opts?.isClosed !== undefined ? { isClosed: opts.isClosed } : {}),
    info: buildLiveDeviceInfoFromProps(mode, "SN-01", { "ro.product.device": "cheetah" }),
    close: opts?.onClose ?? (async () => undefined),
  };
}
function createSessionContext(opts?: ContextOpts) {
  let current = opts?.session ?? null;
  const statuses: string[] = [];
  const deviceChanges: Array<LiveDeviceInfo | null> = [];
  const logs: Array<{
    level: LogEntry["level"];
    message: string;
  }> = [];
  const ctx: RunnerSessionContext = {
    getSession: () => current,
    setSession: (next) => {
      current = next;
    },
    onStepStatus: (id, status, error) => {
      statuses.push(error ? `${id}:${status}:${error}` : `${id}:${status}`);
    },
    onLog: (level, message) => {
      logs.push({ level, message });
    },
    onDeviceChanged: (info) => {
      deviceChanges.push(info);
    },
    onWaitingUser: opts?.onWaitingUser ?? (async () => undefined),
    signal: opts?.signal ?? new AbortController().signal,
    lastRebootAt: opts?.lastRebootAt ?? null,
  };
  return { ctx, statuses, logs, deviceChanges, getSession: () => current };
}
function createMockFastbootDevice(onClose?: () => void) {
  const rx: Uint8Array<ArrayBuffer>[] = [];
  let closeCount = 0;
  let opened = false;
  const alt = {
    alternateSetting: 0, interfaceClass: 0xff, interfaceSubclass: 0x42,
    interfaceProtocol: FASTBOOT_USB_FILTER.protocolCode,
    endpoints: [1, 2].map((endpointNumber) => ({
      endpointNumber,
      direction: endpointNumber === 1 ? "in" : "out",
      type: "bulk",
      packetSize: 512,
    })),
  };
  const iface = { interfaceNumber: 0, alternate: alt, alternates: [alt] };
  const noop = async () => undefined;
  const device = {
    get opened() {
      return opened;
    },
    configuration: { configurationValue: 1, interfaces: [iface] }, configurations: [],
    open: async () => {
      opened = true;
    },
    close: async () => {
      opened = false;
      closeCount += 1;
      onClose?.();
    },
    claimInterface: noop, releaseInterface: noop, clearHalt: noop,
    transferOut: async (_ep: number, data: BufferSource) => {
      const raw = data as Uint8Array;
      const reply = decoder.decode(raw) === "getvar:product" ? "OKAYcheetah" : "FAILnone";
      rx.push(encoder.encode(reply));
      return { bytesWritten: raw.byteLength, status: "ok" as const };
    },
    transferIn: async () => {
      const next = rx.shift();
      const view = next ? new DataView(next.buffer, next.byteOffset, next.byteLength) : null;
      return { data: view, status: "ok" };
    },
  };
  return {
    device: device as unknown as USBDevice,
    markClosed: () => {
      opened = false;
    },
    getCloseCount: () => closeCount,
  };
}
function installFakeTimers(opts: RuntimeOpts) {
  const savedNow = performance.now;
  const savedSetTimeout = globalThis.setTimeout;
  const savedClearTimeout = globalThis.clearTimeout;
  let now = opts.startNow ?? 1_000;
  let nextId = 1;
  const delays: number[] = [];
  const activeTimers = new Set<number>();
  const clearedTimers: number[] = [];
  performance.now = () => now;
  globalThis.setTimeout = ((cb: () => void, ms?: number) => {
    const id = nextId;
    nextId += 1;
    const delay = Number(ms ?? 0);
    delays.push(delay);
    activeTimers.add(id);
    opts.onTimer?.(delay, id);
    if (opts.autoAdvance === false) {
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    queueMicrotask(() => {
      if (activeTimers.delete(id)) {
        now += delay;
        cb();
      }
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    const timerId = Number(handle);
    if (activeTimers.delete(timerId)) {
      clearedTimers.push(timerId);
    }
  }) as typeof clearTimeout;
  const restore = () => {
    performance.now = savedNow;
    globalThis.setTimeout = savedSetTimeout;
    globalThis.clearTimeout = savedClearTimeout;
  };
  return { delays, activeTimers, clearedTimers, restore };
}
async function withMockRuntime(opts: RuntimeOpts, run: (rt: MockRuntime) => Promise<void>) {
  const saved = ["navigator", "isSecureContext"].map((key) => ({
    key,
    descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
  }));
  const { restore, ...timerState } = installFakeTimers(opts);
  let listeners = 0;
  let detaches = 0;
  const devices = opts.devices ?? [];
  const usb = {
    getDevices: () => (opts.onGetDevices ? opts.onGetDevices() : Promise.resolve(devices)),
    requestDevice: () => Promise.resolve(devices[0]),
    addEventListener: () => {
      listeners += 1;
      opts.onDisconnectAttach?.(listeners);
    },
    removeEventListener: () => {
      detaches += 1;
      listeners = Math.max(0, listeners - 1);
    },
  };
  const defineGlobal = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  };
  defineGlobal("navigator", { usb, userAgent: "Chrome/130" });
  defineGlobal("isSecureContext", true);
  try {
    await run({ ...timerState, getListeners: () => listeners, getDetaches: () => detaches });
  } finally {
    restore();
    for (const { key, descriptor } of saved) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  }
}
function runOverlap(
  ctx: RunnerSessionContext, prior: ConnectedUsbSession, dev: USBDevice,
  check: (op: Promise<ConnectedUsbSession | null>, rt: MockRuntime) => Promise<void>,
) {
  const onGetDevices = async () => {
    ctx.setSession(prior);
    return [dev];
  };
  return withMockRuntime({ devices: [dev], onGetDevices }, (rt) =>
    check(tryReconnectSession(ctx, ["fastboot"], 0), rt));
}
describe("runnerSession", () => {
  it("detects abort errors and formats execution errors", () => {
    const ctrl = new AbortController();
    const sig = ctrl.signal;
    assert.equal(isAbortError(new Error("boom"), sig), false);
    assert.equal(isAbortError(new DOMException("aborted", "AbortError"), sig), true);
    assert.equal(isAbortError(Object.assign(new Error("c"), { name: "AbortError" }), sig), true);
    assert.equal(formatExecutionError(new Error("disk full"), sig), "disk full");
    assert.equal(formatExecutionError(new Error("   "), sig), "Error:    ");
    assert.equal(formatExecutionError("plain failure", sig), "plain failure");
    ctrl.abort();
    assert.equal(isAbortError(new Error("other"), sig), true);
    assert.equal(formatExecutionError(new Error("x"), sig), "Flashing stopped by user.");
  });
  it("handles waitWithAbort settlement, rejection, abort, and listener cleanup", async () => {
    const ctrl = new AbortController();
    const mid = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
    const origRem = ctrl.signal.removeEventListener.bind(ctrl.signal);
    ctrl.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      added += 1;
      origAdd(...args);
    }) as typeof origAdd;
    ctrl.signal.removeEventListener = ((...args: Parameters<typeof origRem>) => {
      removed += 1;
      origRem(...args);
    }) as typeof origRem;
    await waitWithAbort(Promise.resolve(), ctrl.signal);
    await assert.rejects(waitWithAbort(Promise.reject(new Error("usb err")), ctrl.signal), /usb/);
    assert.deepEqual([added, removed], [2, 2]);
    ctrl.abort();
    await assertAbort(waitWithAbort(Promise.reject(new Error("late")), ctrl.signal));
    const waiting = waitWithAbort(Promise.withResolvers<void>().promise, mid.signal);
    mid.abort();
    await assertAbort(waiting);
  });
  it("handles sleepWithAbort immediate delay, pre-abort, and timer cleanup", async () => {
    await withMockRuntime({ autoAdvance: true }, async (rt) => {
      const sig = new AbortController().signal;
      await Promise.all([sleepWithAbort(0, sig), sleepWithAbort(-5, sig)]);
      assert.deepEqual([rt.delays, rt.activeTimers.size], [[0, 0], 0]);
    });
    await withMockRuntime({ autoAdvance: false }, async (rt) => {
      await assertAbort(sleepWithAbort(10, AbortSignal.abort()));
      assert.equal(rt.delays.length, 0);
      const mid = new AbortController();
      const pending = sleepWithAbort(60_000, mid.signal);
      mid.abort();
      await assertAbort(pending);
      assert.deepEqual([rt.activeTimers.size, rt.clearedTimers.length], [0, 1]);
    });
  });
  it("validates usable modes and formats prompts for empty, mixed, and specific modes", () => {
    const fb = makeSession("fastboot");
    const ok = hasUsableMode;
    const modeSets: UsbConnectionMode[][] = [["fastboot"], [], ["fastbootd"]];
    assert.deepEqual(modeSets.map((m) => ok(fb, m)), [true, true, false]);
    assert.equal(ok(makeSession("fastboot", { opened: false }), ["fastboot"]), false);
    assert.equal(ok(makeSession("fastboot", { ready: false }), ["fastboot"]), false);
    assert.equal(ok(makeSession("fastboot", { isClosed: true }), ["fastboot"]), false);
    assert.equal(ok(makeSession("adb-sideload"), ["adb-sideload"]), true);
    assert.equal(ok(makeSession("adb-sideload", { kind: "fastboot" }), []), false);
    assert.match(formatRequiredModePrompt([]), /Fastboot or ADB mode.*Check device/);
    assert.match(
      formatRequiredModePrompt(ALL_REBOOT_MODES), /Fastboot or ADB mode.*Check device/,
    );
    assert.match(formatRequiredModePrompt(["fastboot", "adb-sideload"]), /Fastboot or ADB mode/);
    assert.match(formatRequiredModePrompt(["adb-sideload"]), /Apply from ADB.*Check device/);
    assert.match(formatRequiredModePrompt(["adb-device", "adb-sideload"]), /adb-device or adb-/);
    assert.match(formatRequiredModePrompt(["fastbootd"]), /userspace fastbootd/);
    assert.match(formatRequiredModePrompt(["fastboot", "fastbootd"]), /Bootloader \/ Fastboot/);
    assert.match(formatRequiredModePrompt(["adb-recovery"]), /Recovery mode/);
    assert.match(formatRequiredModePrompt(["adb-device"]), /adb-device mode/);
  });
  it("clears session state on close and handles checkpoint completion and aborts", async () => {
    let closeCalls = 0;
    let called = false;
    const onClose = async () => {
      closeCalls += 1;
      throw new Error(`detached:${closeCalls}`);
    };
    const closeEnv = createSessionContext({ session: makeSession("fastboot", { onClose }) });
    const okEnv = createSessionContext();
    await closeAndClearSession(closeEnv.ctx);
    assert.deepEqual(
      [closeEnv.getSession(), closeCalls, closeEnv.deviceChanges], [null, 1, [null]],
    );
    await requestUserCheckpoint(okEnv.ctx, STEP, "Connect device now.");
    assert.deepEqual(okEnv.statuses, ["cp:waiting-user", "cp:running"]);
    assert.deepEqual(okEnv.logs, [{ level: "info", message: "Connect device now." }]);
    const pre = createSessionContext({
      signal: AbortSignal.abort(),
      onWaitingUser: async () => {
        called = true;
      },
    });
    await assertAbort(requestUserCheckpoint(pre.ctx, STEP, "Skip"));
    assert.equal(called, false);
    const mid = new AbortController();
    const midEnv = createSessionContext({
      signal: mid.signal,
      onWaitingUser: () => {
        mid.abort();
        return Promise.withResolvers<void>().promise;
      },
    });
    await assertAbort(requestUserCheckpoint(midEnv.ctx, STEP, "Wait"));
    assert.deepEqual(midEnv.statuses, ["cp:waiting-user"]);
  });
  it("reuses usable sessions, reconnects WebUSB, polls, and handles deadline", async () => {
    const usable = makeSession("fastboot");
    const reuse = createSessionContext({ session: usable }).ctx;
    assert.equal(await tryReconnectSession(reuse, ["fastboot"], 0), usable);
    let closed = 0;
    let polls = 0;
    const wrong = makeSession("adb-device", {
      onClose: async () => {
        closed += 1;
      },
    });
    const noUsb = createSessionContext({ session: wrong });
    assert.equal(await tryReconnectSession(noUsb.ctx, ["fastboot"], 0), null);
    assert.deepEqual([closed, noUsb.getSession()], [1, null]);
    const mock = createMockFastbootDevice();
    const env = createSessionContext();
    const onGetDevices = async () => {
      polls += 1;
      return polls >= 2 ? [mock.device] : [];
    };
    await withMockRuntime({ onGetDevices }, async (rt) => {
      const found = await tryReconnectSession(env.ctx, ["fastboot"], IDLE_WAIT_MS);
      assert.deepEqual([found?.info.mode, env.getSession()], ["fastboot", found]);
      assert.deepEqual(rt.delays, [RECONNECT_POLL_MS]);
      await found?.close();
    });
    await withMockRuntime({}, async (rt) => {
      const ctx = createSessionContext().ctx;
      assert.equal(await tryReconnectSession(ctx, ["fastboot"], IDLE_WAIT_MS), null);
      assert.deepEqual(rt.delays, [RECONNECT_POLL_MS, RECONNECT_POLL_MS, 300]);
    });
    const ctrl = new AbortController();
    await withMockRuntime({ autoAdvance: false, onTimer: () => ctrl.abort() }, async (rt) => {
      const ctx = createSessionContext({ signal: ctrl.signal }).ctx;
      await assertAbort(tryReconnectSession(ctx, ["fastboot"], IDLE_WAIT_MS));
      assert.deepEqual([rt.activeTimers.size, rt.clearedTimers.length], [0, 1]);
    });
  });
  it("handles unusable reconnects and different- or same-device overlap races", async () => {
    const dropped = createMockFastbootDevice();
    const racing = createMockFastbootDevice();
    const shared = createMockFastbootDevice();
    const envDiff = createSessionContext();
    const envSame = createSessionContext();
    const onDisconnectAttach = (count: number) => {
      if (count === 2) {
        dropped.markClosed();
      }
    };
    await withMockRuntime({ devices: [dropped.device], onDisconnectAttach }, async (rt) => {
      assert.equal(await tryReconnectSession(createSessionContext().ctx, ["fastboot"], 0), null);
      assert.deepEqual([rt.getListeners(), rt.getDetaches()], [0, 2]);
    });
    const manual = makeSession("fastboot");
    await runOverlap(envDiff.ctx, manual, racing.device, async (op) => {
      assert.deepEqual([await op, envDiff.getSession()], [manual, manual]);
      assert.ok(racing.getCloseCount() >= 1);
    });
    const abortCtrl = new AbortController();
    const abortDev = createMockFastbootDevice(() => abortCtrl.abort());
    const envAbort = createSessionContext({ signal: abortCtrl.signal });
    await runOverlap(envAbort.ctx, manual, abortDev.device, (op) => assertAbort(op));
    let manualSession: ConnectedUsbSession | null = null;
    const onGetDevices = async () => {
      manualSession = await requestAndConnectUsbDevice();
      envSame.ctx.setSession(manualSession);
      return [shared.device];
    };
    await withMockRuntime({ devices: [shared.device], onGetDevices }, async () => {
      const adopted = await tryReconnectSession(envSame.ctx, ["fastboot"], 0);
      assert.ok(adopted && adopted !== manualSession && adopted.usbDevice.opened);
      assert.equal(await adopted.fastboot?.getVar("product"), "cheetah");
      assert.equal(envSame.getSession(), adopted);
      assert.equal(hasUsableMode(manualSession!, ["fastboot"]), false);
      await adopted.close();
    });
  });
  it("handles stale overlap replacement, abort, and concurrent install on close", async () => {
    let staleClosed = 0;
    const makeStaleSession = (onClose: () => unknown) =>
      makeSession("adb-device", {
        onClose: async () => {
          await onClose();
        },
      });
    const replacedDevice = createMockFastbootDevice();
    const abortedDevice = createMockFastbootDevice();
    const concurrentDevice = createMockFastbootDevice();
    const reopenedDevice = createMockFastbootDevice();
    const replacedEnv = createSessionContext();
    const abortCtrl = new AbortController();
    const abortedEnv = createSessionContext({ signal: abortCtrl.signal });
    const concurrentEnv = createSessionContext();
    const reopenedEnv = createSessionContext();
    const replacement = makeSession("fastboot");
    const closedStale = makeStaleSession(() => { staleClosed += 1; });
    await runOverlap(replacedEnv.ctx, closedStale, replacedDevice.device, async (op) => {
      const adopted = await op;
      assert.ok(adopted);
      assert.equal(staleClosed, 1);
      assert.equal(replacedEnv.getSession(), adopted);
      await adopted.close();
    });
    const abortedStale = makeStaleSession(() => { abortCtrl.abort(); });
    await runOverlap(abortedEnv.ctx, abortedStale, abortedDevice.device, async (op) => {
      await assertAbort(op);
      assert.ok(abortedDevice.getCloseCount() >= 1 && abortedEnv.getSession() === null);
    });
    const concurrentStale = makeStaleSession(() => { concurrentEnv.ctx.setSession(replacement); });
    await runOverlap(concurrentEnv.ctx, concurrentStale, concurrentDevice.device, async (op) => {
      assert.deepEqual([await op, concurrentEnv.getSession()], [replacement, replacement]);
      assert.ok(concurrentDevice.getCloseCount() >= 1);
    });
    let manualNew: ConnectedUsbSession | null = null;
    const reopenedStale = makeStaleSession(async () => {
      manualNew = await requestAndConnectUsbDevice();
      reopenedEnv.ctx.setSession(manualNew);
    });
    await runOverlap(reopenedEnv.ctx, reopenedStale, reopenedDevice.device, async (op, rt) => {
      const adopted = await op;
      assert.equal(adopted, manualNew);
      assert.equal(await adopted?.fastboot?.getVar("product"), "cheetah");
      await adopted?.close();
      assert.equal(rt.getListeners(), 0);
    });
  });
  it("selects reboot vs idle waits and repeats checkpoints in ensureSessionMode", async () => {
    const acquired = makeSession("fastbootd");
    for (const { rebootAt, want } of [
      { rebootAt: 5_000, want: REBOOT_WAIT_MS }, { rebootAt: null, want: IDLE_WAIT_MS },
      { rebootAt: 20_000, want: IDLE_WAIT_MS }, { rebootAt: Number.NaN, want: IDLE_WAIT_MS },
    ]) {
      await withMockRuntime({ startNow: 10_000 }, async (rt) => {
        const env = createSessionContext({
          lastRebootAt: rebootAt,
          onWaitingUser: async () => {
            env.ctx.setSession(acquired);
          },
        });
        assert.equal(await ensureSessionMode(env.ctx, STEP, ["fastbootd"]), acquired);
        assert.equal(rt.delays.reduce((a, b) => a + b, 0), want);
      });
    }
    await withMockRuntime({ startNow: 1_000 }, async (rt) => {
      let prompts = 0;
      const env = createSessionContext({
        onWaitingUser: async (_step, prompt) => {
          assert.match(prompt, /userspace fastbootd/);
          prompts += 1;
          if (prompts === 2) {
            env.ctx.setSession(acquired);
          }
        },
      });
      assert.equal(await ensureSessionMode(env.ctx, STEP, ["fastbootd"]), acquired);
      const total = rt.delays.reduce((a, b) => a + b, 0);
      assert.deepEqual([prompts, total], [2, IDLE_WAIT_MS + CHECKPOINT_WAIT_MS]);
    });
  });
});
