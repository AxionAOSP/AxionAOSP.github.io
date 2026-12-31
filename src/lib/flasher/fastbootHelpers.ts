// SPDX-License-Identifier: Apache-2.0

import {
  SPARSE_BLOCK_BYTES,
  SPARSE_HEADER_BYTES,
  isSparseImage,
  normalizeSlotName,
  parseSparseHeader,
  splitSparseImage,
} from "./fastbootProtocol";
import {
  NON_SUPER_VALUES,
  deriveTopologyFromFastbootVars,
  parseFastbootUint,
  parseVarBool,
} from "./fastbootTopology";
import type { LiveDeviceInfo, LogEntry, TransferProgress } from "./types";
import { assertNotAborted } from "./usbDevice";

export { SPARSE_BLOCK_BYTES, SPARSE_HEADER_BYTES };

export type LogCallback = (level: LogEntry["level"], message: string) => void;
export type ProgressCallback = (progress: TransferProgress) => void;

export interface FastbootTransferOptions {
  onProgress?: ProgressCallback;
  signal?: AbortSignal;
}

interface ParsedFlashPartition {
  targetName: string;
  base: string;
  raw: boolean;
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
export const MAX_DOWNLOAD_UINT32 = 0xffffffff;

const CONTROL_CHARS_RE = / *[\u0000-\u001f\u007f]+ */g;

export const PROBE_VARS = [
  "product", "serialno", "unlocked", "secure", "current-slot", "slot-count",
  "is-userspace", "dynamic-partition", "virtual-ab", "is-virtual-ab",
  "snapshot-update-status", "has-slot:boot", "super-partition-name",
  "max-download-size", "version-bootloader", "version-baseband",
  "is-logical:system", "is-logical:system_a", "is-logical:system_b",
  "partition-size:super", "partition-type:super",
] as const;

export class FastbootCommandError extends Error {
  override readonly name = "FastbootCommandError";
}

export function stripPartitionQualifiers(partition: string): string {
  return partition
    .replace(/:.*$/, "")
    .trim()
    .replace(/^(.+)_(?:a|b|ab)$/i, "$1");
}

export function requireArg(value: string, label: string, forbidColon = false): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Fastboot ${label} cannot be empty.`);
  }
  if (forbidColon && trimmed.includes(":")) {
    throw new Error(`Fastboot ${label} cannot contain colons.`);
  }
  return trimmed;
}

export function parseFlashPartitionName(partition: string): ParsedFlashPartition {
  const trimmed = requireArg(partition, "partition name");
  const colonIndex = trimmed.indexOf(":");
  const raw = colonIndex >= 0;
  if (raw && trimmed.slice(colonIndex + 1).toLowerCase() !== "raw") {
    throw new Error(`Unsupported Fastboot partition qualifier in "${trimmed}".`);
  }

  const rawTarget = raw ? trimmed.slice(0, colonIndex) : trimmed;
  const targetName = requireArg(rawTarget, "partition name");
  const base = requireArg(stripPartitionQualifiers(targetName), "partition name");
  return { targetName, base, raw };
}

export function sanitizeText(raw: string): string {
  return raw.replace(CONTROL_CHARS_RE, " ").trim();
}

export function resolveMaxDownloadSize(rawLimit: number): number {
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    return DEFAULT_MAX_DOWNLOAD_BYTES;
  }
  return Math.min(Math.floor(rawLimit), MAX_DOWNLOAD_UINT32);
}

export function resolveSuperName(rawName: string | undefined): string {
  const trimmed = rawName?.trim() ?? "";
  if (!trimmed || trimmed.includes(":") || NON_SUPER_VALUES.has(trimmed.toLowerCase())) {
    return "super";
  }
  return trimmed;
}

export async function readSparsePrefix(blob: Blob): Promise<Uint8Array | null> {
  if (blob.size < SPARSE_HEADER_BYTES) {
    return null;
  }
  return new Uint8Array(await blob.slice(0, SPARSE_HEADER_BYTES).arrayBuffer());
}

export async function getUnsparseSize(blob: Blob, maxDownloadSize?: number): Promise<number> {
  const headerBytes = await readSparsePrefix(blob);
  if (!headerBytes || !isSparseImage(headerBytes)) {
    const splitRaw =
      maxDownloadSize !== undefined && blob.size > resolveMaxDownloadSize(maxDownloadSize);
    if (splitRaw) {
      return Math.ceil(blob.size / SPARSE_BLOCK_BYTES) * SPARSE_BLOCK_BYTES;
    }
    return blob.size;
  }

  const header = parseSparseHeader(headerBytes);
  const totalBytes = header.totalBlocks * header.blockSize;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw new RangeError(`Invalid sparse unsparse size: ${totalBytes}`);
  }
  return totalBytes;
}

export async function collectUploadChunks(
  blob: Blob,
  maxLimit: number,
  signal?: AbortSignal
): Promise<Blob[]> {
  assertNotAborted(signal);
  const chunks: Blob[] = [];
  for await (const chunk of splitSparseImage(blob, maxLimit)) {
    assertNotAborted(signal);
    if (chunk.size === 0 || chunk.size > maxLimit) {
      throw new Error(`Invalid upload chunk size (${chunk.size}B); limit ${maxLimit}B.`);
    }
    chunks.push(chunk);
  }
  return chunks;
}

function normalizeVarEntries(vars: Record<string, string>): Map<string, string> {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(vars)) {
    const trimmedKey = key.trim().toLowerCase();
    if (trimmedKey.length > 0) {
      normalized.set(trimmedKey, value);
    }
  }
  return normalized;
}

export function buildLiveDeviceInfo(
  usbDevice: USBDevice,
  vars: Record<string, string>
): LiveDeviceInfo {
  const normalizedVars = normalizeVarEntries(vars);
  const isUserspace = parseVarBool(normalizedVars.get("is-userspace")) === true;
  const currentSlot = normalizeSlotName(normalizedVars.get("current-slot"));
  const topology = deriveTopologyFromFastbootVars(vars);
  const product = normalizedVars.get("product")?.trim() ?? "";
  const isDynamic = topology === "ab-vab" || topology.endsWith("-dynamic");
  const slotCount =
    parseFastbootUint(normalizedVars.get("slot-count")) ?? (topology.startsWith("ab-") ? 2 : 0);
  const snap = normalizedVars.get("snapshot-update-status")?.trim().toLowerCase();
  const maxDownload = parseFastbootUint(normalizedVars.get("max-download-size")) ?? 0;

  return {
    mode: isUserspace ? "fastbootd" : "fastboot",
    product,
    codename: product,
    slotCount,
    serial: normalizedVars.get("serialno")?.trim() || usbDevice.serialNumber?.trim() || "",
    currentSlot,
    isUserspace,
    bootloaderUnlocked: parseVarBool(normalizedVars.get("unlocked")),
    secure: parseVarBool(normalizedVars.get("secure")),
    maxDownloadSize: resolveMaxDownloadSize(maxDownload),
    hasDynamicPartitions: isDynamic ? true : topology.endsWith("-legacy") ? false : null,
    isVirtualAb: topology === "ab-vab" ? true : topology !== "unknown" ? false : null,
    snapshotUpdateStatus: snap || null,
    superPartitionName: resolveSuperName(normalizedVars.get("super-partition-name")),
    installedVersion: null,
    installedDisplayVersion: null,
    installedFlavor: null,
    installedReleaseType: null,
    installedIncremental: null,
    installedBuildDateUtc: null,
    detectedTopology: topology,
    rawProperties: { ...vars },
  };
}
