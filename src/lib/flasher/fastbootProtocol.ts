// SPDX-License-Identifier: Apache-2.0

import type { FastbootResponse, SlotFlashPolicy } from "./types";

export {
  SPARSE_BLOCK_BYTES, SPARSE_HEADER_BYTES, SPARSE_HEADER_MAGIC,
  isSparseImage, parseSparseHeader, splitSparseImage,
} from "./sparseImage";

export const FASTBOOT_USB_FILTER = {
  classCode: 0xff,
  subclassCode: 0x42,
  protocolCode: 0x03,
} as const;

const STATUS_PREFIX_BYTES = 4;
const DATA_HEX_LENGTH = 8;
const MAX_FASTBOOT_COMMAND_BYTES = 4096;
const MAX_UINT32 = 0xffffffff;
const HEX_RADIX = 16;
const MIN_AB_SLOT_COUNT = 2;
const SHORT_SLOT_SUFFIX_LENGTH = 2;
const DUAL_SLOT_SUFFIX_LENGTH = 3;

const DATA_HEX_PATTERN = /^[0-9a-fA-F]{8}$/;
const HEX_UINT_PATTERN = /^(?:0[xX])?[0-9a-fA-F]+$/;

const FASTBOOT_STATUSES: ReadonlySet<string> = new Set(["OKAY", "FAIL", "DATA", "INFO", "TEXT"]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export interface SlotTargetContext {
  slotCount: number;
  currentSlot: string | null;
  hasSlot?: boolean;
}

function isFastbootStatus(value: string): value is FastbootResponse["status"] {
  return FASTBOOT_STATUSES.has(value);
}

function decodeNullTerminatedText(payloadBytes: Uint8Array): string {
  const nulIndex = payloadBytes.indexOf(0);
  const slice = nulIndex >= 0 ? payloadBytes.subarray(0, nulIndex) : payloadBytes;
  return textDecoder.decode(slice);
}

export function parseHexUint(value: string | null | undefined): number | null {
  const trimmed = value?.trim() ?? "";
  if (!HEX_UINT_PATTERN.test(trimmed)) {
    return null;
  }
  const hasPrefix = trimmed.startsWith("0x") || trimmed.startsWith("0X");
  const parsed = Number.parseInt(hasPrefix ? trimmed.slice(2) : trimmed, HEX_RADIX);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseFastbootResponse(bytes: Uint8Array): FastbootResponse {
  if (bytes.byteLength < STATUS_PREFIX_BYTES) {
    throw new Error(
      `Truncated fastboot response: got ${bytes.byteLength}B, need ${STATUS_PREFIX_BYTES}B`
    );
  }
  const statusText = textDecoder.decode(bytes.subarray(0, STATUS_PREFIX_BYTES));
  if (!isFastbootStatus(statusText)) {
    throw new Error(`Unknown fastboot response status: "${statusText}"`);
  }
  const payload = decodeNullTerminatedText(bytes.subarray(STATUS_PREFIX_BYTES));
  if (statusText === "DATA") {
    const dataLength = DATA_HEX_PATTERN.test(payload) ? parseHexUint(payload) : null;
    if (dataLength === null) {
      throw new Error(`Invalid fastboot DATA length payload: "${payload}"`);
    }
    return { status: statusText, payload, dataLength };
  }
  return { status: statusText, payload };
}

export function encodeFastbootCommand(command: string): Uint8Array<ArrayBuffer> {
  if (command.length === 0) {
    throw new Error("Fastboot command cannot be empty");
  }
  if (command.includes("\0")) {
    throw new Error("Fastboot command cannot contain NUL bytes");
  }
  const encoded = textEncoder.encode(command);
  if (encoded.byteLength > MAX_FASTBOOT_COMMAND_BYTES) {
    throw new RangeError(
      `Fastboot command exceeds ${MAX_FASTBOOT_COMMAND_BYTES}B limit (${encoded.byteLength}B)`
    );
  }
  return encoded;
}

export function formatDownloadCommand(byteLength: number): string {
  if (!Number.isInteger(byteLength) || byteLength <= 0 || byteLength > MAX_UINT32) {
    throw new RangeError(`Download byteLength must be 1..${MAX_UINT32}, got ${byteLength}`);
  }
  return `download:${byteLength.toString(HEX_RADIX).padStart(DATA_HEX_LENGTH, "0")}`;
}

export function normalizeSlotName(rawSlot: string | null | undefined): "a" | "b" | null {
  if (rawSlot === null || rawSlot === undefined) {
    return null;
  }
  const trimmed = rawSlot.trim().toLowerCase();
  const normalized = trimmed.startsWith("_") ? trimmed.slice(1) : trimmed;
  return normalized === "a" || normalized === "b" ? normalized : null;
}

export function hasShortSlotSuffix(name: string): boolean {
  return (
    name.length > SHORT_SLOT_SUFFIX_LENGTH &&
    (name.endsWith("_a") || name.endsWith("_b"))
  );
}

function hasExplicitSlotSuffix(basePartition: string): boolean {
  if (basePartition.length > DUAL_SLOT_SUFFIX_LENGTH && basePartition.endsWith("_ab")) {
    return true;
  }
  return hasShortSlotSuffix(basePartition);
}

export function resolvePartitionTargets(
  partition: string, policy: SlotFlashPolicy, slotContext: SlotTargetContext
): string[] {
  const trimmed = partition.trim();
  const colonIndex = trimmed.indexOf(":");
  const basePartition = colonIndex >= 0 ? trimmed.slice(0, colonIndex) : trimmed;
  const qualifier = colonIndex >= 0 ? trimmed.slice(colonIndex) : "";
  if (basePartition.length === 0) {
    throw new Error("Fastboot partition name cannot be empty");
  }
  if (hasExplicitSlotSuffix(basePartition)) {
    return [trimmed];
  }
  if (policy === "ab-suffix") {
    return [`${basePartition}_ab${qualifier}`];
  }
  const hasAbSlots =
    Number.isFinite(slotContext.slotCount) && slotContext.slotCount >= MIN_AB_SLOT_COUNT;
  const isSlotted = slotContext.hasSlot ?? hasAbSlots;
  if (policy === "none" || !isSlotted) {
    return [trimmed];
  }
  if (policy === "all") {
    return [`${basePartition}_a${qualifier}`, `${basePartition}_b${qualifier}`];
  }
  if (policy === "a" || policy === "b") {
    return [`${basePartition}_${policy}${qualifier}`];
  }
  const activeSlot = normalizeSlotName(slotContext.currentSlot);
  if (activeSlot === null) {
    throw new Error("Cannot target active slot because current-slot is unknown.");
  }
  return [`${basePartition}_${activeSlot}${qualifier}`];
}
