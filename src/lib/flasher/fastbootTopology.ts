// SPDX-License-Identifier: Apache-2.0

import {
  hasShortSlotSuffix,
  normalizeSlotName,
  parseHexUint,
} from "./fastbootProtocol";
import type { DeviceTopologyType } from "./types";

const MIN_AB_SLOT_COUNT = 2;
const LOGICAL_VAR_PREFIX = "is-logical:";
const DEFAULT_SUPER_PARTITION = "super";

const PREFIXED_HEX_PATTERN = /^0[xX][0-9a-fA-F]+$/;
const DECIMAL_UINT_PATTERN = /^[0-9]+$/;

const ACTIVE_SNAPSHOT_VALUES: Record<string, true> = {
  snapshotted: true,
  merging: true,
};

export const NON_SUPER_VALUES: ReadonlySet<string> = new Set([
  "",
  "none",
  "no",
  "false",
  "0",
  "unknown",
  "not supported",
]);

const TRUTHY_VAR_VALUES: Record<string, true> = {
  yes: true,
  true: true,
  "1": true,
};

const FALSY_VAR_VALUES: Record<string, true> = {
  no: true,
  false: true,
  "0": true,
};

const SYSTEM_LOGICAL_KEYS: Record<string, true> = {
  "is-logical:system": true,
  "is-logical:system_a": true,
  "is-logical:system_b": true,
};

export function parseVarBool(value: string | null | undefined): boolean | null {
  const key = value?.trim().toLowerCase() ?? "";
  if (Object.hasOwn(TRUTHY_VAR_VALUES, key)) {
    return true;
  }
  return Object.hasOwn(FALSY_VAR_VALUES, key) ? false : null;
}

export function parseFastbootUint(value: string | null | undefined): number | null {
  const trimmed = value?.trim() ?? "";
  if (PREFIXED_HEX_PATTERN.test(trimmed)) {
    return parseHexUint(trimmed);
  }
  if (!DECIMAL_UINT_PATTERN.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function normalizeFastbootVars(vars: Record<string, string>): Map<string, string> {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(vars)) {
    const trimmedKey = key.trim().toLowerCase();
    if (trimmedKey.length > 0) {
      normalized.set(trimmedKey, value.trim().toLowerCase());
    }
  }
  return normalized;
}

function hasVirtualAbStatus(
  vars: Map<string, string>,
  dynamic: boolean | null,
  isUserspace: boolean,
): boolean {
  const vab = parseVarBool(vars.get("virtual-ab"));
  const isVab = parseVarBool(vars.get("is-virtual-ab"));
  if (vab === false || isVab === false) {
    return false;
  }
  if (vab === true || isVab === true) {
    return true;
  }
  const status = vars.get("snapshot-update-status");
  if (!status) {
    return false;
  }
  return (
    Object.hasOwn(ACTIVE_SNAPSHOT_VALUES, status) ||
    (status === "none" && dynamic === true && !isUserspace)
  );
}

function inspectSuperPartitionEvidence(
  vars: Map<string, string>,
  superName: string,
): boolean | null {
  const superSize = parseHexUint(vars.get(`partition-size:${superName}`));
  if (superSize !== null) {
    return superSize > 0;
  }
  const superType = vars.get(`partition-type:${superName}`);
  if (superType !== undefined && superType.length > 0) {
    return !NON_SUPER_VALUES.has(superType);
  }
  return null;
}

function detectDynamicPartitions(
  vars: Map<string, string>,
  isUserspace: boolean,
): boolean | null {
  const dynamicFlag = parseVarBool(vars.get("dynamic-partition"));
  if (dynamicFlag !== null) {
    return dynamicFlag;
  }
  let sawNonLogicalSystem = false;
  for (const [key, value] of vars) {
    if (!key.startsWith(LOGICAL_VAR_PREFIX)) {
      continue;
    }
    const logical = parseVarBool(value);
    if (logical === true) {
      return true;
    }
    if (logical === false && Object.hasOwn(SYSTEM_LOGICAL_KEYS, key)) {
      sawNonLogicalSystem = true;
    }
  }
  const superName = vars.get("super-partition-name");
  let targetSuper: string | null = DEFAULT_SUPER_PARTITION;
  if (superName !== undefined) {
    targetSuper = NON_SUPER_VALUES.has(superName) ? null : superName;
  }
  if (targetSuper !== null) {
    const evidence = inspectSuperPartitionEvidence(vars, targetSuper);
    if (evidence !== null) {
      return evidence;
    }
    if (superName !== undefined && !isUserspace) {
      return true;
    }
  }
  return sawNonLogicalSystem ? false : null;
}

function hasSlottedLogicalVar(vars: Map<string, string>): boolean {
  for (const [key, value] of vars) {
    if (!key.startsWith(LOGICAL_VAR_PREFIX) || parseVarBool(value) !== true) {
      continue;
    }
    if (hasShortSlotSuffix(key.slice(LOGICAL_VAR_PREFIX.length))) {
      return true;
    }
  }
  return false;
}

function detectSlotTopology(vars: Map<string, string>): "ab" | "a-only" | null {
  const slotCount = parseFastbootUint(vars.get("slot-count"));
  if (slotCount !== null) {
    return slotCount >= MIN_AB_SLOT_COUNT ? "ab" : "a-only";
  }
  if (normalizeSlotName(vars.get("current-slot")) !== null) {
    return "ab";
  }
  const hasSlotBoot = parseVarBool(vars.get("has-slot:boot"));
  if (hasSlotBoot !== null) {
    return hasSlotBoot ? "ab" : "a-only";
  }
  if (hasSlottedLogicalVar(vars)) {
    return "ab";
  }
  return parseVarBool(vars.get("is-logical:system")) === true ? "a-only" : null;
}

export function deriveTopologyFromFastbootVars(
  vars: Record<string, string>,
): DeviceTopologyType {
  const normalized = normalizeFastbootVars(vars);
  const slotMode = detectSlotTopology(normalized);
  if (slotMode === null) {
    return "unknown";
  }
  const isUserspace = parseVarBool(normalized.get("is-userspace")) === true;
  const dynamic = detectDynamicPartitions(normalized, isUserspace);
  if (slotMode === "a-only") {
    return dynamic === true ? "a-only-dynamic" : "a-only-legacy";
  }
  if (dynamic !== false && hasVirtualAbStatus(normalized, dynamic, isUserspace)) {
    return "ab-vab";
  }
  return dynamic === true ? "ab-dynamic" : "ab-legacy";
}
