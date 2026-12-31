// SPDX-License-Identifier: Apache-2.0
import { generateAdbKeyPair, restoreAdbKeyPair, type AdbKeyPair } from "./adbCrypto";
import { ADB_MAX_DATA, parseAdbBanner } from "./adbProtocol";
import type { UsbConnectionMode } from "./types";
import { EMPTY_BYTES, type BulkInterfaceInfo } from "./usbDevice";

export { ADB_MAX_DATA };

export interface AdbStreamHandle {
  localId: number;
  remoteId: number;
}

interface AdbBannerInfo {
  mode: UsbConnectionMode;
  serial: string;
  properties: Record<string, string>;
}

export interface AdbSessionState {
  iface: BulkInterfaceInfo | null;
  pendingIface: BulkInterfaceInfo | null;
  corrupted: boolean;
  maxData: number;
  banner: AdbBannerInfo;
}

export const ADB_MIN_MAX_DATA = 1024;
export const ADB_DEFAULT_MAX_DATA = 4096;
export const MAX_HANDSHAKE_PACKETS = 64;
export const MAX_IGNORED_PACKETS = 256;
export const MAX_EMPTY_WRITES = 256;
export const MAX_SHELL_BYTES = 2 * 1024 * 1024;
export const AUTH_STORAGE_KEY = "axion_webflasher_adb_key_v1";

let fallbackKeyPair: AdbKeyPair | null = null;
let inFlightKeyPairPromise: Promise<AdbKeyPair> | null = null;

export function resetAdbKeyPairCache(): void {
  fallbackKeyPair = null;
  inFlightKeyPairPromise = null;
}

export function createEmptySession(): AdbSessionState {
  return {
    iface: null,
    pendingIface: null,
    corrupted: false,
    maxData: ADB_DEFAULT_MAX_DATA,
    banner: parseAdbBanner(EMPTY_BYTES),
  };
}

function tryStorage<T>(action: () => T): T | null {
  try {
    return action();
  } catch {
    return null;
  }
}

function readStoredKeyPair(): AdbKeyPair | null {
  const stored = tryStorage(() => globalThis.localStorage?.getItem(AUTH_STORAGE_KEY));
  if (stored && fallbackKeyPair?.privateKeyPem === stored) {
    return fallbackKeyPair;
  }
  const restored = stored ? tryStorage(() => restoreAdbKeyPair(stored)) : null;
  if (restored) {
    fallbackKeyPair = restored;
    return restored;
  }
  return null;
}

export function loadOrCreateAdbKeyPair(
  generateKey: () => Promise<AdbKeyPair> = generateAdbKeyPair,
): Promise<AdbKeyPair> {
  const existing = readStoredKeyPair() ?? fallbackKeyPair;
  if (existing) {
    return Promise.resolve(existing);
  }
  if (inFlightKeyPairPromise) {
    return inFlightKeyPairPromise;
  }
  const pending: Promise<AdbKeyPair> = generateKey().then((generated) => {
    if (inFlightKeyPairPromise !== pending) {
      return generated;
    }
    const current = readStoredKeyPair() ?? fallbackKeyPair;
    if (current) {
      return current;
    }
    fallbackKeyPair = generated;
    tryStorage(() =>
      globalThis.localStorage?.setItem(AUTH_STORAGE_KEY, generated.privateKeyPem));
    return generated;
  }).finally(() => {
    if (inFlightKeyPairPromise === pending) {
      inFlightKeyPairPromise = null;
    }
  });
  inFlightKeyPairPromise = pending;
  return pending;
}

export function countEmptyWrite(emptyWrites: number, payloadLength: number): number {
  if (payloadLength > 0) {
    return emptyWrites;
  }
  const nextCount = emptyWrites + 1;
  if (nextCount > MAX_EMPTY_WRITES) {
    throw new Error("ADB stream received too many empty WRTE packets.");
  }
  return nextCount;
}
