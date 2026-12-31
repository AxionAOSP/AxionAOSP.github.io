// SPDX-License-Identifier: Apache-2.0

export const EMPTY_BYTES: Uint8Array<ArrayBuffer> = new Uint8Array(0);

const DEFAULT_BULK_PACKET_SIZE = 512;
const DEFAULT_ALTERNATE_SETTING = 0;
const CLAIM_RETRY_DELAYS_MS: readonly number[] = [150, 350];
const CLAIM_INTERFACE_ERROR_RE = /unable to claim(?: the usb)? interface/i;
const SELECT_CONFIG_BUSY_RE = /\bebusy\b|resource busy|unable to set(?: device)? configuration/i;
const DISCONNECT_RE = /disconnect/i;
export const CLAIM_INTERFACE_RECOVERY_MESSAGE =
  "ADB server may be holding this phone. Run 'adb kill-server' to detect your phone.";
const USB_ACCESS_DENIED_MESSAGE =
  "USB access denied. Check permissions or drivers and try again.";
const USB_ERROR_MESSAGE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/access denied|not allowed|securityerror/i, USB_ACCESS_DENIED_MESSAGE],
  [
    /transfer(?:in|out)|transfer error|device (?:was )?disconnected|no device selected/i,
    "Phone disconnected while connecting. Check the cable and try again.",
  ],
  [
    /failed to execute 'open'|unable to open/i,
    "Could not open USB connection. Replug the cable and try again.",
  ],
];

const EXPECTED_DISCONNECT_DOM_ERRORS: Record<string, true> = {
  NetworkError: true,
  NotFoundError: true,
  InvalidStateError: true,
};
const EXPECTED_DISCONNECT_MESSAGE_RE =
  /disconnect|transfer error|no device|not found|closing|unable to claim/i;
const IOS_UA_RE = /iphone|ipad|ipod/i;
const FIREFOX_UA_RE = /firefox/i;
const SAFARI_UA_RE = /safari/i;
const CHROMIUM_UA_RE = /chrome|chromium|edg|opr|brave/i;
const CHROMIUM_HINT =
  "Open this page in Chrome, Edge, Brave, or another Chromium-based browser.";

export interface BulkInterfaceInfo {
  configurationValue: number;
  interfaceNumber: number;
  alternateSetting: number;
  inEndpoint: number;
  outEndpoint: number;
  inPacketSize: number;
  outPacketSize: number;
}

interface OpenAndClaimOptions {
  retryDelayMs?: number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export class UsbInterfaceClaimError extends Error {
  override readonly name = "UsbInterfaceClaimError";

  constructor(message = CLAIM_INTERFACE_RECOVERY_MESSAGE) {
    super(message);
  }
}

export function isClaimInterfaceError(error: unknown): boolean {
  if (error instanceof UsbInterfaceClaimError) return true;
  if (error instanceof DOMException) {
    return error.name === "NetworkError" && CLAIM_INTERFACE_ERROR_RE.test(error.message);
  }
  return error instanceof Error &&
    (error.name === "Error" || error.name === "NetworkError") &&
    CLAIM_INTERFACE_ERROR_RE.test(error.message);
}

export function formatUsbErrorMessage(
  error: unknown, fallback = "Could not connect to phone. Try again."
): string {
  if (error instanceof UsbInterfaceClaimError) {
    return error.message.trim() || CLAIM_INTERFACE_RECOVERY_MESSAGE;
  }
  if (isClaimInterfaceError(error)) {
    return CLAIM_INTERFACE_RECOVERY_MESSAGE;
  }
  if (error instanceof Error && error.name === "SecurityError") {
    return USB_ACCESS_DENIED_MESSAGE;
  }
  const raw = error instanceof Error ? error.message.trim() : "";
  if (!raw) {
    return fallback;
  }
  for (const [pattern, message] of USB_ERROR_MESSAGE_RULES) {
    if (pattern.test(raw)) {
      return message;
    }
  }
  return raw;
}

export function isWebUsbSupported(): boolean {
  return typeof navigator !== "undefined" &&
    globalThis.isSecureContext !== false &&
    typeof navigator.usb !== "undefined";
}

export function getWebUsbUnsupportedReason(): string | null {
  if (typeof navigator === "undefined") {
    return "WebUSB requires a browser environment.";
  }
  if (globalThis.isSecureContext === false) {
    return "WebUSB requires HTTPS (or localhost). Open this page over HTTPS.";
  }
  if (typeof navigator.usb !== "undefined") {
    return null;
  }
  const userAgent = navigator.userAgent || "";
  if (IOS_UA_RE.test(userAgent)) {
    return "iOS/iPadOS browsers do not support WebUSB. " +
      "Use Chrome, Edge, or Brave on desktop or Android.";
  }
  if (FIREFOX_UA_RE.test(userAgent)) {
    return `Firefox does not support WebUSB. ${CHROMIUM_HINT}`;
  }
  if (SAFARI_UA_RE.test(userAgent) && !CHROMIUM_UA_RE.test(userAgent)) {
    return `Safari does not support WebUSB. ${CHROMIUM_HINT}`;
  }
  return `This browser does not support WebUSB. ${CHROMIUM_HINT}`;
}

export function toTransferBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function toUint8Array(data?: DataView | null): Uint8Array<ArrayBuffer> {
  if (!data || data.byteLength === 0) {
    return EMPTY_BYTES;
  }
  if (data.buffer instanceof ArrayBuffer) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return toTransferBuffer(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
}

export function createAbortError(): DOMException {
  return new DOMException("Operation cancelled by user.", "AbortError");
}

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function isExpectedDisconnectError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return Object.hasOwn(EXPECTED_DISCONNECT_DOM_ERRORS, error.name);
  }
  if (error instanceof Error) {
    return EXPECTED_DISCONNECT_MESSAGE_RE.test(error.message);
  }
  return false;
}

function findBulkInterfaceInConfig(config: USBConfiguration, filter: USBDeviceFilter):
  BulkInterfaceInfo | null {
  for (const usbInterface of config.interfaces) {
    for (const alternate of usbInterface.alternates) {
      if (
        (filter.classCode !== undefined && alternate.interfaceClass !== filter.classCode) ||
        (filter.subclassCode !== undefined &&
          alternate.interfaceSubclass !== filter.subclassCode) ||
        (filter.protocolCode !== undefined && alternate.interfaceProtocol !== filter.protocolCode)
      ) {
        continue;
      }
      const inEndpoint = alternate.endpoints.find(
        (endpoint) => endpoint.direction === "in" && endpoint.type === "bulk"
      );
      const outEndpoint = alternate.endpoints.find(
        (endpoint) => endpoint.direction === "out" && endpoint.type === "bulk"
      );
      if (inEndpoint && outEndpoint) {
        return {
          configurationValue: config.configurationValue,
          interfaceNumber: usbInterface.interfaceNumber,
          alternateSetting: alternate.alternateSetting,
          inEndpoint: inEndpoint.endpointNumber,
          outEndpoint: outEndpoint.endpointNumber,
          inPacketSize: inEndpoint.packetSize || DEFAULT_BULK_PACKET_SIZE,
          outPacketSize: outEndpoint.packetSize || DEFAULT_BULK_PACKET_SIZE,
        };
      }
    }
  }
  return null;
}

export function findBulkInterface(usbDevice: USBDevice, filter: USBDeviceFilter):
  BulkInterfaceInfo | null {
  if (
    (filter.vendorId !== undefined && usbDevice.vendorId !== filter.vendorId) ||
    (filter.productId !== undefined && usbDevice.productId !== filter.productId) ||
    (filter.serialNumber !== undefined && usbDevice.serialNumber !== filter.serialNumber)
  ) {
    return null;
  }
  const activeConfig = usbDevice.configuration;
  const activeMatch = activeConfig ? findBulkInterfaceInConfig(activeConfig, filter) : null;
  if (activeMatch) {
    return activeMatch;
  }
  for (const config of usbDevice.configurations) {
    if (config === activeConfig || config.configurationValue === activeConfig?.configurationValue) {
      continue;
    }
    const match = findBulkInterfaceInConfig(config, filter);
    if (match) {
      return match;
    }
  }
  return null;
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveRetryDelays(options?: OpenAndClaimOptions): readonly number[] {
  const retryDelayMs = options?.retryDelayMs;
  return retryDelayMs === undefined
    ? CLAIM_RETRY_DELAYS_MS
    : CLAIM_RETRY_DELAYS_MS.map(() => retryDelayMs);
}

function isDisconnectError(error: unknown): boolean {
  return error instanceof DOMException && (
    error.name === "NotFoundError" ||
    (error.name === "NetworkError" && DISCONNECT_RE.test(error.message))
  );
}

function findDeviceInterface(
  usbDevice: USBDevice, interfaceNumber: number
): USBInterface | undefined {
  return usbDevice.configuration?.interfaces.find(
    (usbInterface) => usbInterface.interfaceNumber === interfaceNumber
  );
}

function isSelectConfigBusyError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === "NetworkError" && !DISCONNECT_RE.test(error.message);
  }
  return error instanceof Error && SELECT_CONFIG_BUSY_RE.test(error.message);
}

async function selectConfigurationOrThrowBusy(
  usbDevice: USBDevice, configurationValue: number, mapBusyError: boolean, signal?: AbortSignal
): Promise<void> {
  try {
    await usbDevice.selectConfiguration(configurationValue);
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (mapBusyError && isSelectConfigBusyError(error)) throw new UsbInterfaceClaimError();
    throw error;
  }
}

async function selectConfigIfNeeded(
  usbDevice: USBDevice, configurationValue: number
): Promise<void> {
  if (usbDevice.configuration?.configurationValue === configurationValue) return;
  await selectConfigurationOrThrowBusy(
    usbDevice, configurationValue, usbDevice.configuration === null
  );
}

async function resetAndSelectConfig(
  usbDevice: USBDevice, configurationValue: number, signal?: AbortSignal
): Promise<void> {
  assertNotAborted(signal);
  let resetCompleted = false;
  try {
    await usbDevice.reset();
    resetCompleted = true;
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (isDisconnectError(error)) throw error;
  }
  assertNotAborted(signal);
  if (!resetCompleted) {
    await selectConfigIfNeeded(usbDevice, configurationValue);
    return;
  }
  await selectConfigurationOrThrowBusy(usbDevice, configurationValue, true, signal);
}

async function prepareClaimAttempt(
  usbDevice: USBDevice, configurationValue: number, shouldReset: boolean, signal?: AbortSignal
): Promise<boolean> {
  assertNotAborted(signal);
  let openedHere = false;
  try {
    if (!usbDevice.opened) {
      await usbDevice.open();
      openedHere = true;
    }
    assertNotAborted(signal);
    if (shouldReset) {
      await resetAndSelectConfig(usbDevice, configurationValue, signal);
    } else {
      await selectConfigIfNeeded(usbDevice, configurationValue);
    }
    assertNotAborted(signal);
    return openedHere;
  } catch (error) {
    if (openedHere) await usbDevice.close().catch(() => undefined);
    throw error;
  }
}

interface ClaimAttemptResult {
  openedHere: boolean;
  claimedHere: boolean;
}

async function claimInterfaceWithRecovery(
  usbDevice: USBDevice, match: BulkInterfaceInfo, allowReset: boolean,
  options?: OpenAndClaimOptions
): Promise<ClaimAttemptResult> {
  const retryDelaysMs = resolveRetryDelays(options);
  const wait = options?.delay ?? delayMs;
  const signal = options?.signal;
  const maxAttempts = retryDelaysMs.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    assertNotAborted(signal);
    let openedHere = false;
    let prepared = false;
    let claimed = false;
    try {
      openedHere = await prepareClaimAttempt(
        usbDevice, match.configurationValue, allowReset && attempt > 0, signal
      );
      prepared = true;
      const wasClaimed = findDeviceInterface(usbDevice, match.interfaceNumber)?.claimed === true;
      await usbDevice.claimInterface(match.interfaceNumber);
      claimed = true;
      assertNotAborted(signal);
      return { openedHere, claimedHere: openedHere || !wasClaimed };
    } catch (error) {
      if (signal?.aborted) {
        await releaseAndCloseDevice(usbDevice, claimed ? match.interfaceNumber : null);
        throw createAbortError();
      }
      if (!isClaimInterfaceError(error) || (attempt === 0 && !prepared)) {
        if (usbDevice.opened) await usbDevice.close().catch(() => undefined);
        throw error;
      }
      await releaseAndCloseDevice(usbDevice, null);
      if (attempt + 1 >= maxAttempts) throw new UsbInterfaceClaimError();
      await wait(retryDelaysMs[attempt], signal);
      assertNotAborted(signal);
    }
  }
  throw new UsbInterfaceClaimError();
}

export async function openAndClaimInterface(
  usbDevice: USBDevice, match: BulkInterfaceInfo, options?: OpenAndClaimOptions
): Promise<void> {
  const signal = options?.signal;
  assertNotAborted(signal);
  const wasAlreadyOpened = usbDevice.opened;
  if (wasAlreadyOpened) {
    await releaseAndCloseDevice(usbDevice, null);
    assertNotAborted(signal);
  }
  const { openedHere, claimedHere } = await claimInterfaceWithRecovery(
    usbDevice, match, wasAlreadyOpened, options
  );
  try {
    const activeSetting =
      findDeviceInterface(usbDevice, match.interfaceNumber)?.alternate.alternateSetting ??
      DEFAULT_ALTERNATE_SETTING;
    if (activeSetting !== match.alternateSetting) {
      await usbDevice.selectAlternateInterface(match.interfaceNumber, match.alternateSetting);
    }
    assertNotAborted(signal);
  } catch (error) {
    if (claimedHere) {
      await usbDevice.releaseInterface(match.interfaceNumber).catch(() => undefined);
    }
    if (openedHere) {
      await usbDevice.close().catch(() => undefined);
    }
    if (signal?.aborted) throw createAbortError();
    throw error;
  }
}

export async function releaseAndCloseDevice(usbDevice: USBDevice, interfaceNumber: number | null):
  Promise<void> {
  if (!usbDevice.opened) return;
  const toRelease = new Set<number>(interfaceNumber === null ? [] : [interfaceNumber]);
  for (const iface of usbDevice.configuration?.interfaces ?? []) {
    if (iface.claimed === true) toRelease.add(iface.interfaceNumber);
  }
  for (const ifaceNumber of toRelease) {
    if (!usbDevice.opened) break;
    await usbDevice.releaseInterface(ifaceNumber).catch(() => undefined);
  }
  if (usbDevice.opened) {
    await usbDevice.close().catch(() => undefined);
  }
}
