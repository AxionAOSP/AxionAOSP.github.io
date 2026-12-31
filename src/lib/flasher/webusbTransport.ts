// SPDX-License-Identifier: Apache-2.0
import { ADB_USB_FILTER } from "./adbProtocol";
import { AdbWebUsbClient } from "./adbTransport";
import { FASTBOOT_USB_FILTER } from "./fastbootProtocol";
import {
  FastbootWebUsbClient, type FastbootTransferOptions, type LogCallback,
} from "./fastbootTransport";
import type { LiveDeviceInfo, UsbConnectionMode } from "./types";
import {
  UsbInterfaceClaimError, assertNotAborted, createAbortError, findBulkInterface,
  formatUsbErrorMessage, getWebUsbUnsupportedReason, isClaimInterfaceError, isWebUsbSupported,
  releaseAndCloseDevice,
} from "./usbDevice";
import { runAbortableUsbConnect } from "./usbTransfer";

export {
  AdbWebUsbClient, FastbootWebUsbClient, UsbInterfaceClaimError, formatUsbErrorMessage,
  getWebUsbUnsupportedReason, isClaimInterfaceError, isWebUsbSupported,
};
export type { FastbootTransferOptions };
export interface ConnectedUsbSession {
  kind: "fastboot" | "adb";
  usbDevice: USBDevice;
  fastboot?: FastbootWebUsbClient;
  adb?: AdbWebUsbClient;
  info: LiveDeviceInfo;
  readonly isClosed?: boolean;
  close(): Promise<void>;
}
type TransportType = "fastboot" | "adb";
type ConnectOptions = {
  onLog?: LogCallback;
  onAuthPrompt?: () => void;
  signal?: AbortSignal;
  acceptedModes?: ReadonlySet<UsbConnectionMode>;
};
const DEFAULT_KINDS: readonly TransportType[] = ["fastboot", "adb"];
const DISCONNECT_MSG = "Phone disconnected while connecting. Check the cable and try again.";
const NO_INTERFACE_MSG = "Phone is not in Fastboot or ADB mode.";
const MODE_KINDS = new Map<UsbConnectionMode, TransportType>([
  ["fastboot", "fastboot"], ["fastbootd", "fastboot"],
  ["adb-device", "adb"], ["adb-recovery", "adb"], ["adb-sideload", "adb"],
]);
const activeSessions = new WeakMap<USBDevice, ConnectedUsbSession>();
const connectingDevices = new WeakSet<USBDevice>();
const closeQuietly = (fn: () => Promise<void> | void): Promise<void> =>
  Promise.resolve().then(fn).catch(() => undefined);
const getAvailableUsb = (): USB | null =>
  isWebUsbSupported() && typeof navigator !== "undefined" ? (navigator.usb ?? null) : null;
const isAbortError = (error: unknown): boolean =>
  (error instanceof DOMException || error instanceof Error) && error.name === "AbortError";
const findMatchingKinds = (usbDevice: USBDevice, kinds: readonly TransportType[]) =>
  kinds.filter((kind) =>
    findBulkInterface(usbDevice, kind === "fastboot" ? FASTBOOT_USB_FILTER : ADB_USB_FILTER)
  );
const isAndroidUsbDevice = (usbDevice: USBDevice): boolean =>
  findMatchingKinds(usbDevice, DEFAULT_KINDS).length > 0;

function awaitWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return operation;
  }
  void operation.catch(() => undefined);
  assertNotAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    const settle = <U>(handler: (value: U) => void) => (value: U) => {
      signal.removeEventListener("abort", onAbort);
      handler(value);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(settle(resolve), settle(reject));
  });
}
function attachDisconnectListener(usbDevice: USBDevice, onDisconnect: () => void): () => void {
  const usb = getAvailableUsb();
  if (!usb || typeof usb.addEventListener !== "function") {
    return () => undefined;
  }
  const onEvent = (event: USBConnectionEvent) => {
    if (event.device === usbDevice) {
      onDisconnect();
    }
  };
  usb.addEventListener("disconnect", onEvent);
  return () => usb.removeEventListener?.("disconnect", onEvent);
}
function createDeviceBusyGuard(usbDevice: USBDevice) {
  let pendingCount = 0;
  let outerDone = false;
  const releaseIfIdle = () => {
    if (outerDone && pendingCount === 0) {
      connectingDevices.delete(usbDevice);
    }
  };
  connectingDevices.add(usbDevice);
  return {
    async track<T>(fn: () => Promise<T>): Promise<T> {
      pendingCount += 1;
      try {
        return await fn();
      } finally {
        pendingCount -= 1;
        releaseIfIdle();
      }
    },
    release() {
      outerDone = true;
      releaseIfIdle();
    },
  };
}
function registerSession(
  kind: TransportType, usbDevice: USBDevice,
  client: FastbootWebUsbClient | AdbWebUsbClient, info: LiveDeviceInfo
): ConnectedUsbSession {
  let closePromise: Promise<void> | null = null;
  let detachDisconnect: () => void = () => undefined;
  const session: ConnectedUsbSession = {
    kind,
    usbDevice,
    info,
    ...(client instanceof FastbootWebUsbClient ? { fastboot: client } : { adb: client }),
    get isClosed(): boolean {
      return closePromise !== null;
    },
    close() {
      if (!closePromise) {
        detachDisconnect();
        closePromise = closeQuietly(() => client.close()).finally(() => {
          if (activeSessions.get(usbDevice) === session) {
            activeSessions.delete(usbDevice);
          }
        });
      }
      return closePromise;
    },
  };
  activeSessions.set(usbDevice, session);
  detachDisconnect = attachDisconnectListener(usbDevice, () => void session.close());
  return session;
}
async function connectSingleKind(
  usbDevice: USBDevice, kind: TransportType, scopedSignal: AbortSignal, options: ConnectOptions
): Promise<ConnectedUsbSession> {
  const client = kind === "fastboot"
    ? new FastbootWebUsbClient(usbDevice, options.onLog)
    : new AdbWebUsbClient(usbDevice, options.onLog, options.onAuthPrompt);
  try {
    await client.connect(scopedSignal);
    assertNotAborted(scopedSignal);
    const info = await client.probeDevice(scopedSignal);
    assertNotAborted(scopedSignal);
    if (options.acceptedModes && !options.acceptedModes.has(info.mode)) {
      throw new Error("Phone is not in the required mode yet.");
    }
    return registerSession(kind, usbDevice, client, info);
  } catch (error) {
    await closeQuietly(() => client.close());
    if (scopedSignal.aborted && usbDevice.opened) {
      await closeQuietly(() => usbDevice.close());
    }
    throw error;
  }
}
async function tryMatchingKinds(
  usbDevice: USBDevice, matchingKinds: readonly TransportType[], scopedSignal: AbortSignal,
  track: <T>(fn: () => Promise<T>) => Promise<T>, options: ConnectOptions
): Promise<ConnectedUsbSession> {
  let firstClaimError: unknown = null;
  let lastError: unknown = null;
  for (const kind of matchingKinds) {
    assertNotAborted(scopedSignal);
    try {
      return await runAbortableUsbConnect(usbDevice, scopedSignal, () =>
        track(() => connectSingleKind(usbDevice, kind, scopedSignal, options))
      );
    } catch (error) {
      if (scopedSignal.aborted || isAbortError(error)) {
        throw error;
      }
      if (!firstClaimError && isClaimInterfaceError(error)) {
        firstClaimError = error;
      }
      lastError = error;
    }
  }
  throw firstClaimError ?? lastError ?? new Error(NO_INTERFACE_MSG);
}
async function prepareDeviceForConnect(
  usbDevice: USBDevice, signal: AbortSignal, track: <T>(fn: () => Promise<T>) => Promise<T>
): Promise<void> {
  const previousSession = activeSessions.get(usbDevice);
  if (previousSession) {
    await awaitWithAbort(track(() => previousSession.close()), signal);
  } else if (usbDevice.opened) {
    await awaitWithAbort(track(() => releaseAndCloseDevice(usbDevice, null)), signal);
  }
}
async function handleConnectError(
  usbDevice: USBDevice, error: unknown, disconnected: boolean, options: ConnectOptions
): Promise<never> {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  if (disconnected) {
    throw new DOMException(DISCONNECT_MSG, "NetworkError");
  }
  if (isClaimInterfaceError(error)) {
    if (usbDevice.opened) {
      await releaseAndCloseDevice(usbDevice, null);
    }
    throw error instanceof UsbInterfaceClaimError ? error : new UsbInterfaceClaimError();
  }
  if (isAbortError(error) ||
      ((error instanceof DOMException || error instanceof Error) &&
        error.name === "NotFoundError")) {
    throw error;
  }
  if (error instanceof DOMException || error instanceof Error) {
    const formatted = formatUsbErrorMessage(error);
    if (formatted !== error.message) {
      throw new Error(formatted);
    }
  }
  throw error;
}
async function connectUsbDevice(
  usbDevice: USBDevice, preferredKinds: readonly TransportType[], options: ConnectOptions
): Promise<ConnectedUsbSession> {
  const { signal } = options;
  assertNotAborted(signal);
  if (connectingDevices.has(usbDevice)) {
    throw new Error("Already connecting to phone.");
  }
  const matchingKinds = findMatchingKinds(usbDevice, preferredKinds);
  if (matchingKinds.length === 0) {
    throw new Error(NO_INTERFACE_MSG);
  }
  const controller = new AbortController();
  let disconnected = false;
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const detachDisconnect = attachDisconnectListener(usbDevice, () => {
    disconnected = true;
    controller.abort();
  });
  const busyGuard = createDeviceBusyGuard(usbDevice);
  try {
    await prepareDeviceForConnect(usbDevice, controller.signal, busyGuard.track);
    return await tryMatchingKinds(
      usbDevice, matchingKinds, controller.signal, busyGuard.track, options
    );
  } catch (error) {
    return await handleConnectError(usbDevice, error, disconnected, options);
  } finally {
    detachDisconnect();
    signal?.removeEventListener("abort", onParentAbort);
    busyGuard.release();
  }
}
export async function forgetUsbDevice(usbDevice: USBDevice): Promise<void> {
  const activeSession = activeSessions.get(usbDevice);
  if (activeSession) {
    await closeQuietly(() => activeSession.close());
  }
  await releaseAndCloseDevice(usbDevice, null);
  if (typeof usbDevice.forget === "function") {
    await usbDevice.forget().catch(() => undefined);
  }
}
export async function connectAuthorizedUsbDevice(
  usbDevice: USBDevice, onLog?: LogCallback, onAuthPrompt?: () => void, signal?: AbortSignal
): Promise<ConnectedUsbSession | null> {
  assertNotAborted(signal);
  if (!isAndroidUsbDevice(usbDevice) || connectingDevices.has(usbDevice) ||
      activeSessions.has(usbDevice)) {
    return null;
  }
  return connectUsbDevice(usbDevice, DEFAULT_KINDS, { onLog, onAuthPrompt, signal });
}
export async function requestAndConnectUsbDevice(
  onLog?: LogCallback, onAuthPrompt?: () => void, signal?: AbortSignal
): Promise<ConnectedUsbSession> {
  assertNotAborted(signal);
  const usb = getAvailableUsb();
  if (!usb) {
    throw new Error(getWebUsbUnsupportedReason() ?? "WebUSB is not supported.");
  }
  const request = usb.requestDevice({ filters: [FASTBOOT_USB_FILTER, ADB_USB_FILTER] });
  const usbDevice = await awaitWithAbort(request, signal);
  assertNotAborted(signal);
  return connectUsbDevice(usbDevice, DEFAULT_KINDS, {
    onLog, onAuthPrompt, signal,
  });
}
export async function reconnectAuthorizedUsbDevice(
  preferredMode: UsbConnectionMode[], onLog?: LogCallback, onAuthPrompt?: () => void,
  signal?: AbortSignal
): Promise<ConnectedUsbSession | null> {
  assertNotAborted(signal);
  const usb = getAvailableUsb();
  const mappedKinds = preferredMode
    .map((mode) => MODE_KINDS.get(mode)).filter((k): k is TransportType => Boolean(k));
  const preferredKinds = preferredMode.length === 0 ? DEFAULT_KINDS : [...new Set(mappedKinds)];
  if (!usb || preferredKinds.length === 0) {
    return null;
  }
  const acceptedModes = preferredMode.length > 0 ? new Set(preferredMode) : undefined;
  const devices = await awaitWithAbort(usb.getDevices(), signal);
  assertNotAborted(signal);
  let loggedClaimWarning = false;
  for (const device of devices) {
    assertNotAborted(signal);
    const matchingKinds = findMatchingKinds(device, preferredKinds);
    if (connectingDevices.has(device) || matchingKinds.length === 0) {
      continue;
    }
    try {
      return await connectUsbDevice(device, matchingKinds, {
        onLog, onAuthPrompt, signal, acceptedModes,
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw createAbortError();
      }
      if (!loggedClaimWarning && isClaimInterfaceError(error)) {
        loggedClaimWarning = true;
        const msg = error instanceof Error ? error.message.trim() : "";
        onLog?.("warn", msg || new UsbInterfaceClaimError().message);
      }
    }
  }
  return null;
}
