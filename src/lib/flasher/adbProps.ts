// SPDX-License-Identifier: Apache-2.0

import type { BuildFlavor, DeviceTopologyType, LiveDeviceInfo, UsbConnectionMode } from "./types";

const AB_SLOT_COUNT = 2;
const NON_AB_SLOT_COUNT = 0;
const POSITIVE_INT_PATTERN = /^\d+$/;

const BOOL_PROP_VALUES: Record<string, boolean> = {
  true: true, "1": true, y: true, yes: true, on: true,
  false: false, "0": false, n: false, no: false, off: false,
};
const SLOT_BY_SUFFIX: Record<string, "a" | "b"> = { _a: "a", a: "a", _b: "b", b: "b" };
const FLASH_LOCKED_UNLOCKED = { "0": true, "1": false } as const;
const VERIFIED_BOOT_UNLOCKED = { orange: true, green: false, yellow: false, red: false } as const;
const FLAVOR_TOKEN_PATTERN = /(?:^|[-_.\s])(vanilla|gms|pico|core|gapps)(?:$|[-_.\s])/i;
const GETPROP_LINE_PATTERN = /^\[([^\]]+)\]:\s*\[(.*)$/;
const RESERVED_PROP_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

const CODENAME_KEYS = [
  "ro.axion.device", "ro.product.device", "ro.product.vendor.device",
  "ro.product.system.device", "ro.build.product",
] as const;
const MANUFACTURER_KEYS = [
  "ro.product.manufacturer", "ro.product.vendor.manufacturer", "ro.product.brand",
] as const;
const PRODUCT_KEYS = ["ro.product.name", "ro.product.model"] as const;
const BUILD_CONTEXT_KEYS = [
  "ro.build.version.incremental", "ro.build.fingerprint", "ro.build.date.utc",
] as const;
const FLAVOR_KEYS = [
  "ro.axion.display.version", "ro.axion.version", "ro.axion.build.flavor",
  "ro.axion.build.variant", "ro.axion.flavor",
] as const;
const AXION_BUILD_MARKER_KEYS = [
  "ro.axion.build.version", "ro.axion.display.version", "ro.axion.version",
  "ro.axion.device", "ro.axion.releasetype",
] as const;

function isSafePropKey(key: string): boolean {
  return key.length > 0 && !RESERVED_PROP_KEYS.has(key) && !(key in Object.prototype);
}

export function parseGetpropOutput(text: string): Record<string, string> {
  const properties: Record<string, string> = {};
  const lines = text.replace(/\r(?=\n|$)/g, "").split("\n");
  let activeKey: string | null = null;
  let activeLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeKey !== null) {
      const next = lines[i + 1];
      const closes =
        line.endsWith("]") &&
        (i === lines.length - 1 || next.trim() === "" || GETPROP_LINE_PATTERN.test(next));
      if (!closes) {
        activeLines.push(line);
        continue;
      }
      activeLines.push(line.slice(0, -1));
      if (isSafePropKey(activeKey)) {
        properties[activeKey] = activeLines.join("\n");
      }
      activeKey = null;
      activeLines = [];
      continue;
    }
    const match = GETPROP_LINE_PATTERN.exec(line);
    if (!match) {
      continue;
    }
    const key = match[1].trim();
    const rest = match[2];
    if (rest.endsWith("]")) {
      if (isSafePropKey(key)) {
        properties[key] = rest.slice(0, -1);
      }
    } else if (key.length > 0) {
      activeKey = key;
      activeLines = [rest];
    }
  }
  return properties;
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function firstNonEmpty(props: Record<string, string>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = nonEmpty(props[key]);
    if (value) {
      return value;
    }
  }
  return null;
}

function lookupProp<T>(value: string | undefined, table: Readonly<Record<string, T>>): T | null {
  const normalized = nonEmpty(value)?.toLowerCase();
  if (!normalized || !Object.hasOwn(table, normalized)) {
    return null;
  }
  return table[normalized];
}

function parseBoolProp(value: string | undefined): boolean | null {
  return lookupProp(value, BOOL_PROP_VALUES);
}

function orBoolProp(first: string | undefined, second: string | undefined): boolean | null {
  const primary = parseBoolProp(first);
  if (primary === true) {
    return true;
  }
  const fallback = parseBoolProp(second);
  if (fallback === true) {
    return true;
  }
  return primary === false || fallback === false ? false : null;
}

export function isAdbMode(mode: UsbConnectionMode): boolean {
  return mode === "adb-device" || mode === "adb-recovery" || mode === "adb-sideload";
}

export function isAxionBuildProps(props: Record<string, string>): boolean {
  return firstNonEmpty(props, AXION_BUILD_MARKER_KEYS) !== null;
}

function resolveInstalledFlavor(props: Record<string, string>): BuildFlavor | null {
  for (const key of FLAVOR_KEYS) {
    const value = nonEmpty(props[key]);
    const match = value ? FLAVOR_TOKEN_PATTERN.exec(value) : null;
    if (match) {
      return match[1].toLowerCase() === "vanilla" ? "VANILLA" : "GMS";
    }
  }
  return null;
}

function detectTopologyFromProps(
  props: Record<string, string>,
  currentSlot: "a" | "b" | null,
  hasDynamicPartitions: boolean | null,
  isVirtualAb: boolean | null,
): DeviceTopologyType {
  const manufacturer = (firstNonEmpty(props, MANUFACTURER_KEYS) ?? "").toLowerCase();
  if (manufacturer.includes("samsung")) {
    return "samsung-recovery-only";
  }
  const abFlag = parseBoolProp(props["ro.build.ab_update"]);
  if (abFlag === true || currentSlot !== null) {
    if (isVirtualAb === true) {
      return "ab-vab";
    }
    return hasDynamicPartitions === true ? "ab-dynamic" : "ab-legacy";
  }
  if (hasDynamicPartitions === true) {
    return "a-only-dynamic";
  }
  const isAOnlyLegacy =
    abFlag === false ||
    hasDynamicPartitions === false ||
    manufacturer.length > 0 ||
    firstNonEmpty(props, BUILD_CONTEXT_KEYS) !== null;
  return isAOnlyLegacy ? "a-only-legacy" : "unknown";
}

function parsePositiveIntProp(value: string | undefined): number | null {
  const raw = nonEmpty(value);
  if (!raw || !POSITIVE_INT_PATTERN.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function resolveSuperPartitionName(
  props: Record<string, string>,
  isAb: boolean,
  currentSlot: "a" | "b" | null,
): string {
  const forced = nonEmpty(props["ro.boot.force_super_partition"]);
  if (forced) {
    return forced;
  }
  const superName = nonEmpty(props["ro.boot.super_partition"]);
  if (!superName || superName === "super") {
    return "super";
  }
  if (isAb && currentSlot) {
    const suffix = `_${currentSlot}`;
    return superName.endsWith(suffix) ? superName : `${superName}${suffix}`;
  }
  return superName;
}

export function buildLiveDeviceInfoFromProps(
  mode: UsbConnectionMode,
  serial: string,
  props: Record<string, string>,
): LiveDeviceInfo {
  const codename = firstNonEmpty(props, CODENAME_KEYS) ?? "";
  const product = firstNonEmpty(props, PRODUCT_KEYS) ?? codename;
  const currentSlot = lookupProp(props["ro.boot.slot_suffix"], SLOT_BY_SUFFIX);
  const isAb = parseBoolProp(props["ro.build.ab_update"]) === true || currentSlot !== null;
  const hasDynamicPartitions = orBoolProp(
    props["ro.boot.dynamic_partitions"],
    props["ro.boot.dynamic_partitions_retrofit"],
  );
  const isVirtualAb = orBoolProp(props["ro.virtual_ab.enabled"], props["ro.virtual_ab.retrofit"]);
  const unlockedFallback =
    lookupProp(props["ro.boot.flash.locked"], FLASH_LOCKED_UNLOCKED) ??
    lookupProp(props["ro.boot.verifiedbootstate"], VERIFIED_BOOT_UNLOCKED);
  const bootloaderUnlocked = isAdbMode(mode) && isAxionBuildProps(props) ? true : unlockedFallback;
  return {
    mode,
    serial,
    product,
    codename,
    bootloaderUnlocked,
    secure: parseBoolProp(props["ro.secure"]),
    maxDownloadSize: 0,
    slotCount: isAb ? AB_SLOT_COUNT : NON_AB_SLOT_COUNT,
    currentSlot,
    isUserspace: mode === "fastbootd",
    hasDynamicPartitions,
    isVirtualAb,
    snapshotUpdateStatus: null,
    superPartitionName: resolveSuperPartitionName(props, isAb, currentSlot),
    installedVersion: nonEmpty(props["ro.axion.build.version"]),
    installedDisplayVersion: nonEmpty(props["ro.axion.display.version"]),
    installedFlavor: resolveInstalledFlavor(props),
    installedReleaseType: nonEmpty(props["ro.axion.releasetype"]),
    installedIncremental: nonEmpty(props["ro.build.version.incremental"]),
    installedBuildDateUtc: parsePositiveIntProp(props["ro.build.date.utc"]),
    detectedTopology: detectTopologyFromProps(
      props, currentSlot, hasDynamicPartitions, isVirtualAb,
    ),
    rawProperties: { ...props },
  };
}
