// SPDX-License-Identifier: Apache-2.0
import { act, createElement, StrictMode, useEffect } from "react";
import { buildLiveDeviceInfoFromProps } from "@/lib/flasher/adbProps";
import { FastbootWebUsbClient } from "@/lib/flasher/fastbootTransport";
import type { FlashPlan, FlashStep, LiveDeviceInfo, LogEntry } from "@/lib/flasher/types";
import { UsbInterfaceClaimError, type ConnectedUsbSession } from "@/lib/flasher/webusbTransport";
import { installTestDom, renderInAct, TestEvent, type TestNode } from "./domTestHarness";
import {
  useFlasherExecution, type FlasherExecutionCatalog, type FlasherExecutionDeps,
  type UseFlasherExecutionOptions, type UseFlasherExecutionResult,
} from "./useFlasherExecution";

export const SPEC = {
  vid: 0x18d1, pid: 0x4ee0, alt: 0x4ee1, bytes: 512, total: 1024, pct: 50,
  bps: 256, ts: 1767225600, deltaMd5: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
};
export const CLAIM_ERR = new UsbInterfaceClaimError("Unable to claim USB interface.");
export const PROGRESS = {
  phase: "Sideloading", transferredBytes: SPEC.bytes, totalBytes: SPEC.total,
  percent: SPEC.pct, bytesPerSecond: SPEC.bps,
};
const noop = () => undefined;
const noopAsync = async (): Promise<void> => undefined;

type UsbConnectionListener = (this: USB, event: USBConnectionEvent) => void;
type SessionOptions = {
  probe?: () => Promise<LiveDeviceInfo>;
  cancel?: () => Promise<void>;
  reboot?: () => Promise<void>;
  usbDevice?: USBDevice;
  codename?: string;
};
type HookExtraOpts = Partial<
  Pick<UseFlasherExecutionOptions, "expectedDeviceCodename" | "isExpectedDevice">
>;
interface FakeUsbApi extends USB {
  devices: USBDevice[];
  listeners: Set<UsbConnectionListener>;
  connectListeners: Set<UsbConnectionListener>;
  getDevicesCalls: number;
  emit: (type: "connect" | "disconnect", device: USBDevice) => void;
}

export const makeUsbDevice = (productId = SPEC.pid, serialNumber = "S1"): USBDevice => ({
  vendorId: SPEC.vid, productId, deviceClass: 0, deviceSubclass: 0, deviceProtocol: 0,
  manufacturerName: "Test", productName: "Device", serialNumber, configuration: null,
  configurations: [], opened: true, open: noopAsync, close: noopAsync, reset: noopAsync,
  selectConfiguration: noopAsync, claimInterface: noopAsync, releaseInterface: noopAsync,
  selectAlternateInterface: noopAsync, clearHalt: noopAsync,
  transferIn: async () => ({ status: "ok", data: new DataView(new ArrayBuffer(0)) }),
  transferOut: async () => ({ bytesWritten: 0, status: "ok" }),
});
export const MOCK_USB = makeUsbDevice();

export function createFakeUsb(devices: USBDevice[] = []): FakeUsbApi {
  const listeners = new Set<UsbConnectionListener>();
  const connectListeners = new Set<UsbConnectionListener>();
  const setFor = (type: string) => (type === "disconnect" ? listeners : connectListeners);
  const usb = Object.assign(new EventTarget(), {
    devices, listeners, connectListeners, getDevicesCalls: 0,
    getDevices: async () => {
      usb.getDevicesCalls += 1;
      return [...usb.devices];
    },
    requestDevice: async () => MOCK_USB,
    addEventListener(
      type: string,
      listener: UsbConnectionListener | EventListenerOrEventListenerObject | null
    ) {
      if (typeof listener === "function") setFor(type).add(listener);
    },
    removeEventListener(
      type: string,
      listener: UsbConnectionListener | EventListenerOrEventListenerObject | null
    ) {
      if (typeof listener === "function") setFor(type).delete(listener);
    },
    emit(type: "connect" | "disconnect", device: USBDevice) {
      const event = Object.assign(new Event(type), { device }) as USBConnectionEvent;
      [...setFor(type)].forEach((listener) => listener.call(usb, event));
    },
  });
  return usb as unknown as FakeUsbApi;
}

export async function withUsb(usb: USB, run: () => Promise<void>): Promise<void> {
  const previous = Object.getOwnPropertyDescriptor(navigator, "usb");
  Object.defineProperty(navigator, "usb", { value: usb, configurable: true });
  try {
    await run();
  } finally {
    if (previous) {
      Object.defineProperty(navigator, "usb", previous);
    } else {
      Reflect.deleteProperty(navigator, "usb");
    }
  }
}

const BASE_DEPS: Partial<FlasherExecutionDeps> = {
  isWebUsbSupported: () => true, getWebUsbUnsupportedReason: () => null,
  rebootReconnectDelayMs: 0, reconnectUsbSession: async () => null,
  connectAuthorizedUsbSession: async () => null, forgetUsbDevice: noopAsync,
};
export const settleUi = () => act(() => Promise.resolve());
export const flushTicks = (action?: () => void) => act(async () => {
  action?.();
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
});
export const dispatchEvent = (target: TestNode, name: string) => flushTicks(() => {
  target.dispatchEvent(new TestEvent(name));
});
export const setVis = (doc: object, value: "visible" | "hidden") => {
  Object.defineProperty(doc, "visibilityState", { value, configurable: true });
};
export const defer = <T,>() => Promise.withResolvers<T>();

export function trackEventCount(node: TestNode, eventName: string) {
  let count = 0;
  const originalAdd = node.addEventListener.bind(node);
  const originalRemove = node.removeEventListener.bind(node);
  node.addEventListener = (type, listener, options) => {
    if (type === eventName) count += 1;
    originalAdd(type, listener, options);
  };
  node.removeEventListener = (type, listener, options) => {
    if (type === eventName) count -= 1;
    originalRemove(type, listener, options);
  };
  return () => count;
}

export function createRunSpy(gate?: Promise<{ succeeded: boolean }>) {
  let count = 0;
  let session: ConnectedUsbSession | null = null;
  const executePlan = async (_plan: FlashPlan, getSession: () => ConnectedUsbSession | null) => {
    count += 1;
    session = getSession();
    return gate ?? { succeeded: true };
  };
  return { count: () => count, session: () => session, executePlan };
}

export function makePlan(overrides?: Partial<FlashPlan>, step?: Partial<FlashStep>): FlashPlan {
  const defaultStep: FlashStep = {
    id: "step-1", type: "adb-sideload", title: "Sideload", detail: "Apply OTA",
    artifactMd5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ...step,
  };
  return {
    deviceCodename: "cheetah", mode: "ota-update", topology: "ab-vab", issues: [],
    cliCommands: [], requiresDestructiveConfirm: false, destructiveSummary: null,
    ...overrides, steps: step ? [defaultStep] : (overrides?.steps ?? [defaultStep]),
  };
}

export function makeSession(options?: SessionOptions) {
  const usb = options?.usbDevice ?? MOCK_USB;
  const info = buildLiveDeviceInfoFromProps("fastboot", usb.serialNumber ?? "S1",
    { "ro.product.device": options?.codename ?? "cheetah" });
  const fastboot = new FastbootWebUsbClient(usb);
  const reboots: string[] = [];
  fastboot.probeDevice = options?.probe ?? (async () => info);
  fastboot.cancelSnapshotUpdate = options?.cancel ?? noopAsync;
  fastboot.reboot = async (target = "system") => {
    reboots.push(target);
    await options?.reboot?.();
  };
  let closed = 0;
  const session: ConnectedUsbSession = {
    kind: "fastboot", usbDevice: usb, fastboot, info,
    get isClosed() { return closed > 0; },
    close: async () => { closed += 1; },
  };
  return { session, reboots, closedCount: () => closed };
}

function makeCatalog(catalogOverrides?: Partial<FlasherExecutionCatalog>) {
  const tracked = { failedDeltaIds: new Set<string>(), preferDelta: true };
  const catalog: FlasherExecutionCatalog = {
    autoSelectUsbDevice: noop, mode: "ota-update", flavor: "GMS", activeBundle: null,
    activeCdnFile: null, effectiveRelease: null, isBundleBlocked: false, setSelectedCdnFile: noop,
    setMode: noop, setFlavor: noop, setLocalPackages: noop,
    setFailedDeltaIds: (updater) => {
      const next = typeof updater === "function" ? updater(tracked.failedDeltaIds) : updater;
      tracked.failedDeltaIds = new Set(next);
    },
    setPreferDelta: (updater) => {
      tracked.preferDelta = typeof updater === "function" ? updater(tracked.preferDelta) : updater;
    },
    ...catalogOverrides,
  };
  return { catalog, tracked };
}

export const expectCodename = (codename: string): HookExtraOpts => (
  { expectedDeviceCodename: codename, isExpectedDevice: (info) => info.codename === codename }
);

export function mountHook(
  deps: Partial<FlasherExecutionDeps>, cat?: Partial<FlasherExecutionCatalog>, strict = false,
  extra?: HookExtraOpts, dom = installTestDom()
) {
  const refs = { mounted: { current: true }, running: { current: false }, cleanups: 0 };
  const logs: string[] = [];
  const { catalog, tracked } = makeCatalog(cat);
  let latest: UseFlasherExecutionResult | null = null;
  const mergedDeps = { ...BASE_DEPS, ...deps };
  const appendLog = (level: LogEntry["level"], message: string) => {
    logs.push(`${level}:${message}`);
  };
  const Probe = ({ nextExtra }: { nextExtra?: HookExtraOpts }) => {
    useEffect(() => {
      refs.mounted.current = true;
      return () => {
        refs.mounted.current = false;
        refs.cleanups += 1;
      };
    }, []);
    latest = useFlasherExecution({
      mountedRef: refs.mounted, isRunningRef: refs.running,
      catalog, deps: mergedDeps, appendLog, ...nextExtra,
    });
    return null;
  };
  const rerender = (nextExtra?: HookExtraOpts) => {
    const node = createElement(Probe, { nextExtra });
    renderInAct(dom.root, strict ? createElement(StrictMode, null, node) : node);
  };
  rerender(extra);
  const state = (): UseFlasherExecutionResult => {
    if (!latest) throw new Error("Execution hook did not mount.");
    return latest;
  };
  return { dom, logs, tracked, refs, state, rerender };
}
